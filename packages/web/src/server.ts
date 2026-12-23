import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Backend } from "./backend.js"
import { broken, brokenEnv } from "./break.js"
import { type AssetConfig, buildEnv, type Config, fileOf, type ServerConfig, serverEnv } from "./config.js"
import { layout } from "./layout.js"
import type { Trace } from "./trace.js"

export type Stands = {
  tag: string
  byName: Map<string, Backend>
  owner: (url: URL, method: string) => Backend | "unserved" | undefined
  assets: Map<string, AssetConfig>
  outside: string[]
  trace: Trace
}

export const tagHeader = "x-specrig-test"

export class Tenancy {
  readonly late: string[] = []
  private readonly live = new Map<string, Stands>()
  private readonly gone = new Map<string, string>()
  private readonly flying = new Map<Stands, number>()
  private current?: Stands

  constructor(readonly idle: Stands) {}

  enter(stands: Stands): void {
    this.live.set(stands.tag, stands)
    this.current = stands
  }

  async leave(stands: Stands, title: string): Promise<void> {
    const deadline = Date.now() + 5000
    while ((this.flying.get(stands) ?? 0) > 0 && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 10))
    }
    this.live.delete(stands.tag)
    this.gone.set(stands.tag, title)
    this.current = undefined
  }

  get running(): Stands {
    return this.current ?? this.idle
  }

  of(tag: string | undefined): Stands | { after: string } {
    const own = tag === undefined ? undefined : this.live.get(tag)
    const ended = tag === undefined ? undefined : this.gone.get(tag)
    if (own) {
      return own
    }
    return ended === undefined ? this.running : { after: ended }
  }

  started(stands: Stands): void {
    this.flying.set(stands, (this.flying.get(stands) ?? 0) + 1)
  }

  finished(stands: Stands): void {
    this.flying.set(stands, (this.flying.get(stands) ?? 1) - 1)
  }
}

const here = path.dirname(fileURLToPath(import.meta.url))
// Run from the sources, as this package's own tests are, the preload is the built one.
const preload = [path.join(here, "preload.js"), path.join(here, "..", "dist", "preload.js")].find((file) => existsSync(file))

const loopback = (host: string) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) || host.endsWith(".localhost")

const kept = 64 * 1024

class Output {
  private text = ""

  add(chunk: Buffer): void {
    this.text = (this.text + chunk.toString("utf8")).slice(-kept)
  }

  tail(lines = 40): string {
    return this.text.split("\n").slice(-lines).join("\n").trim()
  }

  toString(): string {
    return this.text
  }
}

function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []
    stream.on("data", (chunk: Buffer) => chunks.push(chunk))
    stream.on("end", () => done(Buffer.concat(chunks)))
    stream.on("error", fail)
  })
}

const listening = (server: net.Server) =>
  new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as net.AddressInfo).port)))

async function freePort(): Promise<number> {
  const probe = net.createServer()
  const port = await listening(probe)
  await new Promise((done) => probe.close(done))
  return port
}

const hopByHop = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "x-specrig-target", tagHeader, "host", "content-length"]

async function forward(request: http.IncomingMessage, url: URL, body: Buffer, response: http.ServerResponse): Promise<void> {
  const headers = Object.fromEntries(
    Object.entries(request.headers).flatMap(([name, value]) => (hopByHop.includes(name) || value === undefined ? [] : [[name, String(value)]])),
  )
  try {
    const answer = await fetch(url, { method: request.method, headers, body: body.length > 0 ? new Uint8Array(body) : undefined, redirect: "manual" })
    const back = Object.fromEntries([...answer.headers].filter(([name]) => !["content-encoding", "content-length", "transfer-encoding"].includes(name)))
    response.writeHead(answer.status, back)
    response.end(Buffer.from(await answer.arrayBuffer()))
  } catch {
    response.writeHead(502).end()
  }
}

function proxyServer(tenancy: Tenancy): http.Server {
  const tunnels = new WeakSet<net.Socket>()
  const server = http.createServer(async (request, response) => {
    const tunneled = tunnels.has(request.socket) && request.headers.host ? `http://${request.headers.host}${request.url}` : undefined
    const raw = request.headers["x-specrig-target"] ?? (/^https?:\/\//.test(request.url ?? "") ? request.url : tunneled)
    if (typeof raw !== "string") {
      response.writeHead(400).end("specrig: a request that names no origin")
      return
    }
    const url = new URL(raw)
    const tag = request.headers[tagHeader]
    const tenant = tenancy.of(typeof tag === "string" ? tag : undefined)
    if ("after" in tenant) {
      tenancy.late.push(`${request.method} ${url.href} (from the app's server, for "${tenant.after}", after it ended)`)
      response.writeHead(502).end()
      return
    }
    const stands = tenant
    const body = await collect(request)
    const stand = stands.owner(url, request.method ?? "GET")
    if (stand === "unserved") {
      stands.outside.push(`${request.method} ${url.href} (from the app's server: no backend on ${url.origin} takes it)`)
      response.writeHead(502).end()
      return
    }
    if (stand) {
      const ticket = {}
      let gaveUp = false
      stands.trace.serverStarted(ticket)
      tenancy.started(stands)
      response.on("close", () => {
        gaveUp = !response.writableFinished
        if (gaveUp) {
          stands.trace.abandoned(ticket)
        }
        stands.trace.serverFinished(ticket)
        tenancy.finished(stands)
      })
      await stand.take({
        from: "server",
        method: request.method ?? "GET",
        url,
        body: body.length > 0 ? body.toString("utf8") : null,
        ticket,
        gaveUp: () => gaveUp,
        drop: async () => void response.destroy(),
        fulfill: async ({ status, headers, json, body }) => {
          if (response.destroyed) {
            return
          }
          response.writeHead(status, json === undefined ? headers : { "content-type": "application/json", ...headers })
          response.end(body ?? (json === undefined ? undefined : JSON.stringify(json)))
        },
      })
      return
    }
    const asset = stands.assets.get(url.origin)
    const file = asset && fileOf(asset, request.method ?? "GET", url)
    if (file) {
      response.writeHead(200, { "content-type": file.type }).end(file.body)
      return
    }
    if (loopback(url.hostname) || asset?.live) {
      await forward(request, url, body, response)
      return
    }
    if (asset) {
      response.writeHead(204).end()
      return
    }
    stands.outside.push(`${request.method} ${url.href} (from the app's server)`)
    response.writeHead(502).end()
  })
  const outside = (note: string) => tenancy.running.outside.push(note)
  server.on("upgrade", (request: http.IncomingMessage, socket: net.Socket) => {
    const target = request.headers["x-specrig-target"] ?? request.url
    outside(`WS ${target} (from the app's server: a socket the server opens is not stood in for)`)
    socket.destroy()
  })
  server.on("connect", (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    if (request.url?.endsWith(":443")) {
      outside(
        `CONNECT ${request.url} (from the app's server, through its proxy: a stand-in reached that way needs an http:// origin)`,
      )
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
      return
    }
    // Node 24's own clients tunnel plain HTTP through a proxy too: what comes through is served as any request.
    tunnels.add(socket)
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    if (head.length > 0) {
      socket.unshift(head)
    }
    server.emit("connection", socket)
  })
  return server
}

type Reply = { type: "done" | "failed"; id: number; message?: string }

class Control {
  readonly server = net.createServer((socket) => this.accept(socket))
  private readonly waiting = new Map<net.Socket, Map<number, (reply: Reply | undefined) => void>>()
  private ids = 0
  private heard?: (address: { address: string; port: number }) => void
  readonly listened = new Promise<{ address: string; port: number }>((done) => {
    this.heard = done
  })

  constructor(private readonly token: string) {}

  private accept(socket: net.Socket): void {
    socket.setEncoding("utf8")
    let buffer = ""
    socket.on("data", (chunk: string) => {
      buffer += chunk
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        if (message.type === "hello") {
          if (message.token !== this.token) {
            socket.destroy()
            return
          }
          this.waiting.set(socket, new Map())
        } else if (!this.waiting.has(socket)) {
          socket.destroy()
          return
        } else if (message.type === "listen") {
          this.heard?.({ address: message.address, port: message.port })
        } else {
          this.waiting.get(socket)?.get(message.id)?.(message)
        }
      }
    })
    socket.on("error", () => {})
    socket.on("close", () => {
      for (const settle of this.waiting.get(socket)?.values() ?? []) {
        settle(undefined)
      }
      this.waiting.delete(socket)
    })
  }

  async command(method: string, value: number | undefined): Promise<void> {
    const id = ++this.ids
    const replies = [...this.waiting].map(
      ([socket, pending]) =>
        new Promise<Reply | undefined>((done) => {
          pending.set(id, (reply) => {
            pending.delete(id)
            done(reply)
          })
          socket.write(`${JSON.stringify({ type: "clock", id, method, value })}\n`)
        }),
    )
    const failed = (await Promise.all(replies)).find((reply) => reply?.type === "failed")
    if (failed) {
      throw new Error(`the clock of the app's server: ${failed.message}`)
    }
  }

  close(): void {
    for (const socket of this.waiting.keys()) {
      socket.destroy()
    }
    this.server.close()
  }
}

const hostOf = (address: string) =>
  address === "" || address === "0.0.0.0" || address === "::" ? "127.0.0.1" : address.includes(":") ? `[${address}]` : address

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = net.connect({ host, port })
    socket.once("connect", () => {
      socket.destroy()
      done(true)
    })
    socket.once("error", () => done(false))
  })
}

async function polled(port: number, gone: () => boolean): Promise<{ address: string; port: number }> {
  for (;;) {
    for (const address of ["127.0.0.1", "::1"]) {
      if (await connects(address, port)) {
        return { address, port }
      }
    }
    if (gone()) {
      return new Promise(() => {})
    }
    await new Promise((done) => setTimeout(done, 50))
  }
}

const later = (ms: number) => new Promise<"late">((done) => setTimeout(() => done("late"), ms).unref())

function signal(child: ChildProcess, name: NodeJS.Signals): void {
  try {
    if (process.platform === "win32" || child.pid === undefined) {
      child.kill(name)
    } else {
      process.kill(-child.pid, name)
    }
  } catch {
    // It is gone already.
  }
}

export class AppServer {
  private ended?: string

  private constructor(
    readonly url: string,
    private readonly child: ChildProcess,
    private readonly output: Output,
    private readonly exited: Promise<string>,
    private readonly proxy: http.Server,
    private readonly control: Control,
  ) {
    void exited.then((how) => {
      this.ended = how
    })
  }

  static async start(config: Config, tenancy: Tenancy): Promise<AppServer> {
    const server = config.server as ServerConfig
    const token = randomUUID()
    const control = new Control(token)
    const proxy = proxyServer(tenancy)
    const proxyUrl = `http://127.0.0.1:${await listening(proxy)}`
    const controlAddress = `127.0.0.1:${await listening(control.server)}`
    const withPreload = server.preload !== false
    if (withPreload && !preload) {
      throw new Error("@specrig/web is not built: there is no preload to start the app's server with")
    }
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...brokenEnv(),
      PORT: String(await freePort()),
      ...serverEnv(config),
      SPECRIG_CONTROL: controlAddress,
      SPECRIG_PROXY: proxyUrl,
      SPECRIG_TOKEN: token,
      SPECRIG_PASS: JSON.stringify([...tenancy.idle.assets].filter(([, asset]) => asset.live && !asset.files).map(([origin]) => origin)),
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
      NODE_USE_ENV_PROXY: "1",
      NO_UPDATE_NOTIFIER: "1",
      npm_config_update_notifier: "false",
    }
    if (withPreload) {
      env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(preload!).href}`].filter(Boolean).join(" ")
      env.BUN_OPTIONS = [process.env.BUN_OPTIONS, `--preload=${preload}`].filter(Boolean).join(" ")
    }
    const output = new Output()
    const child = spawn(server.command, {
      cwd: config.root,
      env,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout?.on("data", (chunk: Buffer) => output.add(chunk))
    child.stderr?.on("data", (chunk: Buffer) => output.add(chunk))
    const exited = new Promise<string>((done) =>
      child.once("exit", (code, how) => done(code !== null ? `exited with code ${code}` : `was ended by ${how}`)),
    )
    let gone = false
    void exited.then(() => {
      gone = true
    })
    // Without the preload nothing says where the server listens: where it was told to, by server.port or PORT.
    const told = server.port ?? (withPreload ? undefined : Number(env.PORT))
    const ready = told !== undefined ? polled(told, () => gone) : control.listened
    const first = await Promise.race([ready, exited, later(server.timeout ?? 30_000)])
    if (typeof first === "string") {
      signal(child, "SIGKILL")
      proxy.close()
      control.close()
      const why = first === "late" ? `did not listen within ${(server.timeout ?? 30_000) / 1000}s` : first
      throw new Error(`the app's server, \`${server.command}\`, ${why}\n${output.tail()}`)
    }
    return new AppServer(`http://${hostOf(first.address)}:${first.port}`, child, output, exited, proxy, control)
  }

  get log(): string {
    return this.output.toString()
  }

  get ending(): string | undefined {
    return this.ended && `the app's server ${this.ended} during the test\n${this.output.tail()}`
  }

  async clock(method: string, value: number | undefined): Promise<void> {
    if (!this.ended) {
      await this.control.command(method, value)
    }
  }

  async stop(): Promise<string | undefined> {
    const ending = this.ending
    if (!this.ended) {
      signal(this.child, "SIGTERM")
      if ((await Promise.race([this.exited, later(3000)])) === "late") {
        signal(this.child, "SIGKILL")
        await Promise.race([this.exited, later(3000)])
      }
    }
    this.proxy.closeAllConnections()
    this.proxy.close()
    this.control.close()
    return ending
  }
}

const run = () => process.env.SPECRIG_RUN ?? `pid-${process.ppid}`

async function building(command: string, config: Config): Promise<string | undefined> {
  const output = new Output()
  const child = spawn(command, { cwd: config.root, env: { ...process.env, ...brokenEnv(), ...buildEnv(config) }, shell: true, stdio: ["ignore", "pipe", "pipe"] })
  child.stdout?.on("data", (chunk: Buffer) => output.add(chunk))
  child.stderr?.on("data", (chunk: Buffer) => output.add(chunk))
  const code = await new Promise<number | null>((done) => child.once("exit", done))
  return code === 0 ? undefined : `the build, \`${command}\`, exited with code ${code}\n${output.tail()}`
}

function inputs(command: string, config: Config): string | undefined {
  const tests = layout.tests.map((dir) => `:(exclude)${dir}`)
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".", ...tests], { cwd: config.root })
  if (listed.status !== 0) {
    return undefined
  }
  const key = createHash("sha256").update(command).update("\0").update(JSON.stringify(buildEnv(config)))
  const files = [...new Set(listed.stdout.toString("utf8").split("\0").filter(Boolean))].sort()
  for (const file of files) {
    key.update("\0").update(file).update("\0")
    try {
      key.update(readFileSync(path.join(config.root, file)))
    } catch {
      key.update("\0gone")
    }
  }
  return key.digest("hex")
}

type LastBuild = { key: string | null; run: string; failure?: string }

function lastBuild(file: string): LastBuild | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as LastBuild
  } catch {
    return undefined
  }
}

type Decision = "build" | "serve" | { failure: string }

function decided(last: LastBuild | undefined, thisRun: string, key: string | undefined): Decision {
  if (last?.run === thisRun && last.key === (key ?? null)) {
    return last.failure ? { failure: last.failure } : "serve"
  }
  if (key && !process.env.SPECRIG_REBUILD && last?.key === key && !last.failure) {
    return "serve"
  }
  return "build"
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function claimed(lock: string): boolean {
  try {
    mkdirSync(lock)
    writeFileSync(path.join(lock, "pid"), String(process.pid))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error
    }
    const pid = Number(existsSync(path.join(lock, "pid")) ? readFileSync(path.join(lock, "pid"), "utf8") : Number.NaN)
    if (pid && !alive(pid)) {
      rmSync(lock, { recursive: true, force: true })
    }
    return false
  }
}

export async function built(config: Config): Promise<void> {
  const command = config.server?.build
  if (!command) {
    return
  }
  const dir = path.join(os.tmpdir(), "specrig", createHash("sha256").update(config.root).digest("hex").slice(0, 16))
  mkdirSync(dir, { recursive: true })
  const thisRun = run()
  // Under a break every run builds, and no other run serves what it built.
  const key = broken() ? undefined : inputs(command, config)
  const record = path.join(dir, "last.json")
  const lock = path.join(dir, "building")
  for (;;) {
    let decision = decided(lastBuild(record), thisRun, key)
    if (decision === "build" && claimed(lock)) {
      try {
        decision = decided(lastBuild(record), thisRun, key)
        if (decision === "build") {
          const failure = await building(command, config)
          const written = `${record}.${process.pid}`
          writeFileSync(written, JSON.stringify({ key: key ?? null, run: thisRun, ...(failure && { failure }) }))
          renameSync(written, record)
          decision = failure ? { failure } : "serve"
        }
      } finally {
        rmSync(lock, { recursive: true, force: true })
      }
    }
    if (decision === "serve") {
      return
    }
    if (decision !== "build") {
      throw new Error(decision.failure)
    }
    await new Promise((wait) => setTimeout(wait, 200))
  }
}
