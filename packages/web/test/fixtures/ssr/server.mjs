import { readFileSync } from "node:fs"
import http from "node:http"
import https from "node:https"

const api = process.env.API_URL
const port = process.env.SSR_PORT === "env" ? Number(process.env.PORT) : 0
let fired = false

const booted = process.env.BOOT === "1" ? await (await fetch(`${api}/settings`)).json() : undefined

function viaHttp(url) {
  return new Promise((done, fail) => {
    const client = url.startsWith("https:") ? https : http
    client
      .get(url, (response) => {
        let body = ""
        response.on("data", (chunk) => {
          body += chunk
        })
        response.on("end", () => done(JSON.parse(body)))
      })
      .on("error", fail)
  })
}

function viaProxy(url) {
  const proxy = new URL(process.env.HTTPS_PROXY)
  return new Promise((done, fail) => {
    http
      .get({ hostname: proxy.hostname, port: proxy.port, path: url, headers: { host: new URL(url).host } }, (response) => {
        let body = ""
        response.on("data", (chunk) => {
          body += chunk
        })
        response.on("end", () => done(JSON.parse(body)))
      })
      .on("error", fail)
  })
}

function viaTunnel(url) {
  const proxy = new URL(process.env.HTTP_PROXY)
  const target = new URL(url)
  return new Promise((done, fail) => {
    http
      .request({ hostname: proxy.hostname, port: proxy.port, method: "CONNECT", path: `${target.hostname}:${target.port || 80}` })
      .on("connect", (_, socket) => {
        http
          .get({ createConnection: () => socket, path: target.pathname, headers: { host: target.host } }, (response) => {
            let body = ""
            response.on("data", (chunk) => {
              body += chunk
            })
            response.on("end", () => done(JSON.parse(body)))
          })
          .on("error", fail)
      })
      .on("error", fail)
      .end()
  })
}

const list = (items) => `<ul>${items.map((item) => `<li>${item.name}</li>`).join("")}</ul>`

const pages = {
  "/": async () => list(await (await fetch(`${api}/items`)).json()),
  "/hydrated": async () => `${list(await (await fetch(`${api}/items`)).json())}<script>fetch("${api}/items")</script>`,
  "/http": async () => list(await viaHttp(`${api}/items`)),
  "/proxied": async () => list(await viaProxy(`${api}/items`)),
  "/tunneled": async () => list(await viaTunnel(`${api}/items`)),
  "/note": async () => `<p>${await (await fetch(`${api}/note`)).text()}</p>`,
  "/paced": async () => {
    const items = fetch(`${api}/items`).then((response) => response.json())
    await new Promise((done) => setTimeout(done, 10))
    const note = fetch(`${api}/note`).then((response) => response.text())
    return `${list(await items)}<p>${await note}</p>`
  },
  "/live": async () => {
    const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }
    await new Promise((done) => http.get(`${api}/live`, { headers: upgrade }).on("upgrade", done).on("error", done).on("response", done))
    return "<p>tried</p>"
  },
  "/library": async () => `<p>${await (await fetch("https://cdn.shop.test/library.js")).text()}</p>`,
  "/elsewhere": async () => {
    await fetch("https://elsewhere.example/x").catch(() => {})
    return "<p>done</p>"
  },
  "/crash": async () => {
    setImmediate(() => {
      throw new Error("the server crashed")
    })
    return "<p>bye</p>"
  },
  "/arm": async () => {
    setTimeout(() => {
      fired = true
    }, 10_000)
    return "<p>armed</p>"
  },
  "/state": async () => `<p>${fired ? "fired" : "waiting"}</p>`,
  "/today": async () => `<time>${new Date().toISOString().slice(0, 10)}</time>`,
  "/booted": async () => `<p>${booted?.name}</p>`,
  "/pid": async () => `<p>${process.pid}</p>`,
  "/later": async () => {
    setTimeout(() => fetch(`${api}/items`).catch(() => {}), 300)
    return "<p>later</p>"
  },
  "/built": async () => `<p>${readFileSync(process.env.BUILD_OUT, "utf8")}</p>`,
}

http
  .createServer(async (request, response) => {
    const page = pages[new URL(request.url, "http://app").pathname]
    try {
      const body = page ? await page() : "<p>not found</p>"
      response.writeHead(page ? 200 : 404, { "content-type": "text/html" })
      response.end(`<!doctype html><title>shop</title>${body}`)
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain" })
      response.end(String(error))
    }
  })
  .listen(port, "127.0.0.1")
