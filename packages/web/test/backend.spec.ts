import path from "node:path"
import { type BrowserContext, expect, type Page, type Request, type Route, test } from "@playwright/test"
import { Backend } from "../src/backend.js"
import { Contract } from "../src/contract.js"
import { Trace } from "../src/trace.js"

type Answer = { status?: number; json?: unknown; body?: string; headers?: Record<string, string>; dropped?: string }

async function ask(backend: Backend, method: string, url: string, body?: unknown): Promise<Answer> {
  let answer: Answer = {}
  const route = {
    request: () => ({ method: () => method, url: () => url, postData: () => (body === undefined ? null : JSON.stringify(body)) }),
    fulfill: async (a: Answer) => {
      answer = a
    },
    abort: async (dropped: string) => {
      answer = { dropped }
    },
  } as unknown as Route
  await backend.answer(route)
  return answer
}

// A request that may wait for its answer: what it was answered with, once it is.
async function send(backend: Backend, method: string, url: string, failure: string | null = null) {
  const sent: { answer?: Answer } = {}
  const request = { method: () => method, url: () => url, postData: () => null, failure: () => failure && { errorText: failure } }
  const route = {
    request: () => request,
    fulfill: async (a: Answer) => {
      sent.answer = a
    },
    abort: async (dropped: string) => {
      sent.answer = { dropped }
    },
  } as unknown as Route
  await backend.answer(route)
  return sent
}

const quote = (label: string) => ({ label })

test("the most specific reply the query matches answers", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/prices", 200, quote("any"))
  shop.replyTo("GET", "/prices", { code: "S2" }, 200, quote("S2"))
  shop.replyTo("GET", "/prices", { code: "S2", promo: "SUMMER" }, 200, quote("S2 SUMMER"))
  shop.replyTo("GET", "/prices", { "period[]": ["1w", "1m"] }, 200, quote("1w 1m"))

  expect((await ask(shop, "GET", "https://shop.test/prices?code=S1")).json).toEqual(quote("any"))
  expect((await ask(shop, "GET", "https://shop.test/prices?code=S2&facility=F1")).json).toEqual(quote("S2"))
  expect((await ask(shop, "GET", "https://shop.test/prices?code=S2&promo=SUMMER")).json).toEqual(quote("S2 SUMMER"))
  expect((await ask(shop, "GET", "https://shop.test/prices?period[]=1w&period[]=1m")).json).toEqual(quote("1w 1m"))
  expect((await ask(shop, "GET", "https://shop.test/prices?period[]=1w")).json).toEqual(quote("any"))
})

test("a reply declared again for the same query replaces the first", async () => {
  const shop = new Backend(new Trace())
  shop.replyTo("GET", "/prices", { code: "S2" }, 200, quote("first"))
  shop.replyTo("GET", "/prices", { code: "S2" }, 404, quote("second"))

  expect(await ask(shop, "GET", "https://shop.test/prices?code=S2")).toMatchObject({ status: 404, json: quote("second") })
})

test("a segment in braces answers any value, and the exact path wins", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/orders/{id}", 200, quote("any"))
  shop.reply("GET", "/orders/7", 200, quote("seven"))

  expect((await ask(shop, "GET", "https://shop.test/orders/random")).json).toEqual(quote("any"))
  expect((await ask(shop, "GET", "https://shop.test/orders/7")).json).toEqual(quote("seven"))
  expect((await ask(shop, "GET", "https://shop.test/orders/7/lines")).status).toBe(501)
})

test("requests asked for by a segment in braces are all that the segment takes", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/orders/{id}", 200, quote("any"))
  await ask(shop, "GET", "https://shop.test/orders/1")
  await ask(shop, "GET", "https://shop.test/orders/2")

  expect(shop.requests("GET", "/orders/{id}").map((r) => r.path)).toEqual(["/orders/1", "/orders/2"])
  expect(shop.requests("GET", "/orders/2").map((r) => r.path)).toEqual(["/orders/2"])
})

test("a reply's headers are answered beside the ones the stand always sends", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/export", 200, "a;b", { "content-disposition": 'attachment; filename="export.csv"' })

  const { headers } = await ask(shop, "GET", "https://shop.test/export")

  expect(headers).toMatchObject({ "content-disposition": 'attachment; filename="export.csv"', "access-control-allow-origin": "*" })
})

test("a reply whose content type is not JSON is answered as it is", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/export", 200, "a;b", { "content-type": "text/csv" })
  shop.reply("GET", "/items", 200, ["a;b"])

  const text = await ask(shop, "GET", "https://shop.test/export")
  const json = await ask(shop, "GET", "https://shop.test/items")

  expect([text.body, text.json]).toEqual(["a;b", undefined])
  expect([json.body, json.json]).toEqual([undefined, ["a;b"]])
})

test("an answer is worked out from each request", async () => {
  const shop = new Backend(new Trace())
  shop.replyWith("POST", "/orders/{id}", (r) => [201, { id: r.path.split("/").at(-1), sku: (r.body as { sku: string }).sku }], {
    "x-answer": "own",
  })

  for (const [id, sku] of [
    ["1", "a"],
    ["2", "b"],
  ]) {
    expect(await ask(shop, "POST", `https://shop.test/orders/${id}`, { sku })).toMatchObject({
      status: 201,
      json: { id, sku },
      headers: { "x-answer": "own" },
    })
  }
})

test("an answer may change with what reached the backend", async () => {
  const shop = new Backend(new Trace())
  shop.replyWith("GET", "/session", () => (shop.requests("GET", "/session").length === 1 ? [401, quote("expired")] : [200, quote("fresh")]))

  expect((await ask(shop, "GET", "https://shop.test/session")).status).toBe(401)
  expect(await ask(shop, "GET", "https://shop.test/session")).toMatchObject({ status: 200, json: quote("fresh") })
})

test("an answer worked out is a reply naming no query", async () => {
  const shop = new Backend(new Trace())
  shop.replyWith("GET", "/prices", () => [200, quote("worked out")])
  shop.replyTo("GET", "/prices", { code: "S2" }, 200, quote("S2"))

  expect((await ask(shop, "GET", "https://shop.test/prices?code=S1")).json).toEqual(quote("worked out"))
  expect((await ask(shop, "GET", "https://shop.test/prices?code=S2")).json).toEqual(quote("S2"))
  shop.reply("GET", "/prices", 200, quote("declared"))
  expect((await ask(shop, "GET", "https://shop.test/prices")).json).toEqual(quote("declared"))
})

test("the contract checks an answer worked out", async () => {
  const shop = new Backend(new Trace(), new Contract(path.join(import.meta.dirname, "fixtures", "shop.yaml"), "shop", "Error"))
  shop.replyWith("GET", "/items/{id}", () => [200, { name: "box" }])

  await ask(shop, "GET", "https://shop.test/items/1")

  expect(shop.violations).toHaveLength(1)
})

test("a call no reply answers is recorded and refused", async () => {
  const shop = new Backend(new Trace())

  expect((await ask(shop, "GET", "https://shop.test/prices?code=S1")).status).toBe(501)
  expect(shop.unanswered).toEqual(["GET /prices?code=S1"])
})

test("what the contract does not allow is recorded on either side", async () => {
  const contract = new Contract(path.join(import.meta.dirname, "fixtures", "shop.yaml"), "shop", "Error")
  const shop = new Backend(new Trace(), contract)
  shop.reply("GET", "/items/1", 200, { name: "box" })

  await ask(shop, "GET", "https://shop.test/items/1")
  await ask(shop, "DELETE", "https://shop.test/items/1")

  expect(shop.violations).toHaveLength(2)
})

test("a request is traced as the contract's route that takes it", async () => {
  const trace = new Trace()
  const shop = new Backend(trace, new Contract(path.join(import.meta.dirname, "fixtures", "shop.yaml"), "shop"))
  shop.reply("GET", "/items/7", 200, {})
  shop.reply("GET", "/items/new", 200, {})

  await ask(shop, "GET", "https://shop.test/items/7")
  await ask(shop, "GET", "https://shop.test/items/new")

  expect(trace.records.map((r) => r.name)).toEqual(["GET /items/{id}", "GET /items/new"])
})

test("a request to a backend with no contract is traced as it was sent", async () => {
  const trace = new Trace()
  const shop = new Backend(trace)
  shop.reply("GET", "/items/7", 200, {})

  await ask(shop, "GET", "https://shop.test/items/7")

  expect(trace.records.map((r) => r.name)).toEqual(["GET /items/7"])
})

test("a request is traced with what it was answered: a refusal by its type, unless that is a link", async () => {
  const trace = new Trace()
  const shop = new Backend(trace)
  shop.reply("GET", "/items", 200, [])
  shop.reply("POST", "/orders", 409, { type: "sold_out" })
  shop.reply("GET", "/orders", 404, { type: "https://shop.test/problems/404" })
  shop.reply("DELETE", "/orders", 403)

  await ask(shop, "GET", "https://shop.test/items")
  await ask(shop, "POST", "https://shop.test/orders")
  await ask(shop, "GET", "https://shop.test/orders")
  await ask(shop, "DELETE", "https://shop.test/orders")

  expect(trace.records.map((r) => r.error ?? r.answered)).toEqual(["HTTP 200", "HTTP 409 sold_out", "HTTP 404", "HTTP 403"])
})

test("a held request is traced with no answer until its release", async () => {
  const trace = new Trace()
  const shop = new Backend(trace)
  shop.reply("GET", "/items", 200, [])
  shop.hold("GET", "/items")

  await send(shop, "GET", "https://shop.test/items")
  expect(trace.records[0].answered).toBeUndefined()

  await shop.release("GET", "/items")
  expect(trace.records[0].answered).toBe("HTTP 200")
})

test("a held request waits, and is answered on release with what the backend answers by then", async () => {
  const shop = new Backend(new Trace())
  shop.hold("GET", "/items")

  const sent = await send(shop, "GET", "https://shop.test/items")
  expect(sent.answer).toBeUndefined()

  shop.reply("GET", "/items", 200, [quote("Tea")])
  await shop.release("GET", "/items")
  expect(sent.answer).toMatchObject({ status: 200, json: [quote("Tea")] })
})

test("a dropped request reaches the backend and is left with no answer, until a reply is declared again", async () => {
  const trace = new Trace()
  const shop = new Backend(trace)
  shop.reply("POST", "/orders", 201, quote("made"))
  shop.drop("POST", "/orders")

  expect(await ask(shop, "POST", "https://shop.test/orders")).toEqual({ dropped: "connectionreset" })
  shop.reply("POST", "/orders", 201, quote("made"))

  expect(await ask(shop, "POST", "https://shop.test/orders")).toMatchObject({ status: 201 })
  expect(shop.requests("POST", "/orders")).toHaveLength(2)
  expect(shop.unanswered).toEqual([])
})

test("a drop takes what its query names, and a held request is dropped on release", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/prices", 200, quote("any"))
  shop.drop("GET", "/prices", { code: "S2" })
  shop.hold("GET", "/prices", { code: "S2" })

  const [other, held] = [await send(shop, "GET", "https://shop.test/prices?code=S1"), await send(shop, "GET", "https://shop.test/prices?code=S2")]
  expect([other.answer?.json, held.answer]).toEqual([quote("any"), undefined])
  await shop.release("GET", "/prices", { code: "S2" })

  expect(held.answer).toEqual({ dropped: "connectionreset" })
})

test("a hold on a segment in braces takes any value, and is released by the same path", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/orders/{id}", 200, quote("any"))
  shop.hold("GET", "/orders/{id}")

  const sent = await send(shop, "GET", "https://shop.test/orders/7")
  expect(sent.answer).toBeUndefined()

  await shop.release("GET", "/orders/{id}")
  expect(sent.answer).toMatchObject({ status: 200, json: quote("any") })
})

test("a request that comes after the release is answered at once", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/items", 200, [])
  shop.hold("GET", "/items")
  await shop.release("GET", "/items")

  expect((await send(shop, "GET", "https://shop.test/items")).answer).toMatchObject({ status: 200 })
})

test("the hold naming the most of the query takes the request, and each is released on its own", async () => {
  const shop = new Backend(new Trace())
  shop.reply("GET", "/items", 200, [])
  shop.hold("GET", "/items", { q: "te" })
  shop.hold("GET", "/items", { q: "tea" })

  const te = await send(shop, "GET", "https://shop.test/items?q=te")
  const tea = await send(shop, "GET", "https://shop.test/items?q=tea")
  await shop.release("GET", "/items", { q: "tea" })

  expect([te.answer, tea.answer]).toEqual([undefined, expect.objectContaining({ status: 200 })])
  await shop.release("GET", "/items", { q: "te" })
  expect(te.answer).toMatchObject({ status: 200 })
})

test("an answer no step released is named, unless the app gave up on the request", async () => {
  const shop = new Backend(new Trace())
  shop.hold("GET", "/items")

  await send(shop, "GET", "https://shop.test/items?q=te", "net::ERR_ABORTED")
  await send(shop, "GET", "https://shop.test/items?q=tea")

  expect(shop.unreleased).toEqual(["GET /items?q=tea"])
})

test("releasing what no step held is refused", async () => {
  const shop = new Backend(new Trace())
  shop.hold("GET", "/items", { q: "te" })

  await expect(shop.release("GET", "/items")).rejects.toThrow("GET /items")
})

// A page whose button runs `click`, and whose every other path the backend stand-in answers.
async function shopping(context: BrowserContext, page: Page, click: string) {
  const trace = new Trace()
  await trace.watch(context)
  const shop = new Backend(trace)
  await context.route("https://shop.test/**", async (route) => {
    if (new URL(route.request().url()).pathname !== "/") {
      await shop.answer(route)
    } else {
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><button>Go</button><script>document.querySelector("button").onclick = () => { ${click} }</script>`,
      })
    }
  })
  await page.goto("https://shop.test/")
  trace.act("Action", "they click Go")
  return { trace, shop }
}

test("a held answer does not keep the step waiting, and the page takes it once released", async ({ context, page }) => {
  const { trace, shop } = await shopping(
    context,
    page,
    `fetch("/items").then((r) => r.json()).then((items) => { document.title = items[0].label })`,
  )
  shop.reply("GET", "/items", 200, [quote("Tea")])
  shop.hold("GET", "/items")

  await page.getByRole("button").click()
  const start = Date.now()
  await trace.settle()
  expect(Date.now() - start).toBeLessThan(150)
  expect(await page.title()).toBe("")

  await shop.release("GET", "/items")
  await expect(page).toHaveTitle("Tea")
})

test("what a round's answers make the page send is the next round, whichever answer it read first", async ({ context, page }) => {
  const { trace, shop } = await shopping(
    context,
    page,
    `fetch("/slow").then(() => {
      const begun = performance.now()
      while (performance.now() - begun < 150) {}
      fetch("/after-slow")
    })
    fetch("/fast").then(() => fetch("/after-fast"))`,
  )
  for (const path of ["/slow", "/fast", "/after-slow", "/after-fast"]) {
    shop.reply("GET", path, 200, {})
  }

  await page.getByRole("button").click()
  await trace.settle()

  const round = Object.fromEntries(trace.records.map((r) => [r.name, r.round]))
  expect(round["GET /slow"]).toBe(round["GET /fast"])
  expect(round["GET /after-slow"]).toBe(round["GET /after-fast"])
  expect(round["GET /after-fast"]).toBe(round["GET /fast"]! + 1)
})

test("what a socket's greeting makes the page send is in the round of what opened the socket, however slow it opens", async ({
  context,
  page,
}) => {
  const backends: Backend[] = []
  await context.routeWebSocket("wss://shop.test/**", async (ws) => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    backends[0].connect({
      url: new URL(ws.url()),
      send: (text) => ws.send(text),
      close: () => void ws.close(),
      onMessage: (handler) => ws.onMessage((message) => handler(message.toString())),
      onClose: (handler) => ws.onClose(() => handler()),
    })
  })
  const { trace, shop } = await shopping(
    context,
    page,
    `fetch("/me").then(() => {
      new WebSocket("wss://shop.test/inbox").onmessage = () => fetch("/auth")
      fetch("/summary")
    })`,
  )
  backends.push(shop)
  for (const path of ["/me", "/summary", "/auth"]) {
    shop.reply("GET", path, 200, {})
  }
  shop.socket("/inbox", { open: () => [{ event: "hello" }] })

  await page.getByRole("button").click()
  await trace.settle()

  const round = Object.fromEntries(trace.records.map((r) => [r.name, r.round]))
  expect(round["GET /auth"]).toBe(round["GET /summary"])
})

test("what the page sent before a round is answered is in that round, however late the browser tells of it", async ({ context, page }) => {
  const late = (listener: (request: Request) => void) => (request: Request) => setTimeout(() => listener(request), 200)
  const slow = new Proxy(context, {
    get: (target, name) =>
      name === "on" ? (event: string, listener: (request: Request) => void) => target.on(event as "request", event.startsWith("request") ? late(listener) : listener) : Reflect.get(target, name, target),
  })
  const trace = new Trace()
  await trace.watch(slow)
  const shop = new Backend(trace)
  shop.reply("GET", "/me", 200, {})
  shop.reply("GET", "/cart", 200, {})
  await context.route("https://shop.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/") {
      await route.fulfill({ contentType: "text/html", body: `<!doctype html><button>Go</button><script>document.querySelector("button").onclick = () => { fetch("/me"); fetch("/cart") }</script>` })
      return
    }
    if (path === "/cart") {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    await shop.answer(route)
  })
  await page.goto("https://shop.test/")
  trace.act("Action", "they click Go")

  await page.getByRole("button").click()
  await trace.settle()

  const round = Object.fromEntries(trace.records.map((r) => [r.name, r.round]))
  expect(round["GET /cart"]).toBe(round["GET /me"])
})

test("what the page sends once the user acts again is the next round, though the round before is not answered yet", async ({
  context,
  page,
}) => {
  const { trace, shop } = await shopping(
    context,
    page,
    `window.clicks = (window.clicks ?? 0) + 1
    if (window.clicks === 1) {
      fetch("/menu")
      setTimeout(() => {}, 300)
    } else {
      fetch("/logout")
    }`,
  )
  shop.reply("GET", "/menu", 200, {})
  shop.reply("GET", "/logout", 200, {})

  await page.getByRole("button").click()
  await page.getByRole("button").click()
  await trace.settle()

  const round = Object.fromEntries(trace.records.map((r) => [r.name, r.round]))
  expect(round["GET /logout"]).toBeGreaterThan(round["GET /menu"]!)
})

test("what a page has in flight is waited for while it moves through its history", async ({ context, page }) => {
  const { trace, shop } = await shopping(
    context,
    page,
    `fetch("/items").then(() => fetch("/more")).then(() => { document.title = "loaded" })
    setTimeout(() => history.replaceState({}, "", "/?q=tea"), 20)`,
  )
  shop.reply("GET", "/items", 200, [])
  shop.reply("GET", "/more", 200, [])

  await page.getByRole("button").click()
  await trace.settle()

  expect(await page.title()).toBe("loaded")
})

test("a request a step holds does not keep the rest of its round waiting", async ({ context, page }) => {
  const { shop } = await shopping(context, page, `fetch("/items"); fetch("/other").then(() => { document.title = "other" })`)
  shop.reply("GET", "/items", 200, [])
  shop.reply("GET", "/other", 200, {})
  shop.hold("GET", "/items")

  await page.getByRole("button").click()

  await expect(page).toHaveTitle("other")
  await shop.release("GET", "/items")
})

test("a request the page leaves behind is traced with no answer", async ({ context, page }) => {
  const { trace, shop } = await shopping(context, page, `fetch("/items"); setTimeout(() => { location.href = "/?left" }, 20)`)
  shop.hold("GET", "/items")

  await page.getByRole("button").click()
  await page.waitForURL("**/?left")
  await trace.settle()

  expect(trace.records.filter((r) => r.dir === "out").map((r) => r.error)).toEqual(["no answer"])
})

test("a dropped request fails in the page, is sent once and traced with no answer", async ({ context, page }) => {
  const { trace, shop } = await shopping(context, page, `fetch("/orders", { method: "POST" }).catch((e) => { document.title = e.name })`)
  shop.drop("POST", "/orders")

  await page.getByRole("button").click()
  await trace.settle()

  await expect(page).toHaveTitle("TypeError")
  expect(trace.records.filter((r) => r.dir === "out").map((r) => [r.name, r.error])).toEqual([["POST /orders", "no answer"]])
})

test("a request the app gives up on, once the test's clock passes its timeout, is not named", async ({ context, page }) => {
  const { trace, shop } = await shopping(
    context,
    page,
    `fetch("/items", { signal: AbortSignal.timeout(10000) }).catch(() => { document.title = "gave up" })`,
  )
  await page.clock.install()
  shop.hold("GET", "/items")

  await page.getByRole("button").click()
  await trace.settle()
  await page.clock.runFor(10000)

  await expect(page).toHaveTitle("gave up")
  await trace.settle()
  expect(shop.unreleased).toEqual([])
  expect(trace.records.filter((r) => r.dir === "out").map((r) => r.error)).toEqual(["no answer"])
})
