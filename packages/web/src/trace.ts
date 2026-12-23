import type { BrowserContext, Frame, Page, Request } from "@playwright/test"
import type { Traced } from "./flows.js"
import { Sources } from "./sources.js"

// A timer of up to a second is how a page puts off what it sends: a debounce, a retry.
const short = 1000
// What a page arms within a second of a step still belongs to it; a timer that keeps
// re-arming itself past that is a clock, and nothing waits for it.
const horizon = 1000
// A timer not done this long after it was due is held by the test's clock, not the page.
const late = 100
const quiet = 50
const binding = "__specrigTimer"
const idle = "__specrigIdle"
const input = "__specrigInput"

type Armed = { at: number; due: number }

// A problem type that is a link names no refusal.
function refusal(status: number, body: unknown): string {
  const type = (body as { type?: unknown } | null | undefined)?.type
  return typeof type === "string" && type && !type.includes(":") ? `HTTP ${status} ${type}` : `HTTP ${status}`
}

// What the app sends after an action belongs to it until the next action or set-up:
// a page answers a click later than the step that clicked returns, or puts it off.
export class Trace {
  readonly records: Traced[] = []
  scenario?: { feature: string; scenario: string }
  private readonly ignore: Set<string>
  private readonly sources = new Sources()
  private step = ""
  private context?: BrowserContext
  private app?: string
  private pending = new Set<Request>()
  private told = new Map<Frame, number>()
  private heard = new Map<Frame, number>()
  private lagging?: number
  private serving = new Set<object>()
  private holding = new Set<object>()
  private loading = new Set<Frame>()
  private queued = new Map<object, () => void>()
  private asked = new WeakMap<object, Traced>()
  private conducting = false
  private round = 0
  private timers = new Map<Frame, Map<number, Armed>>()
  private until = Infinity
  private lastActivity = 0

  constructor({ ignore = [] }: { ignore?: string[] } = {}) {
    this.ignore = new Set(ignore)
  }

  async watch(context: BrowserContext, app?: string): Promise<void> {
    this.context = context
    this.app = app
    context.on("request", (request) => this.started(request))
    context.on("requestfinished", (request) => this.finished(request))
    context.on("requestfailed", (request) => {
      this.abandoned(request)
      this.finished(request)
    })
    const listen = (page: Page) => page.on("framenavigated", (frame) => this.navigated(frame))
    context.pages().forEach(listen)
    context.on("page", listen)
    await context.exposeBinding(binding, ({ frame }, event: "armed" | "done", id: number, delay: number, place?: string) =>
      event === "armed" ? this.armed(frame, id, delay, place) : this.done(frame, id),
    )
    // What the page sends once the user acts is not what the answers of the round caused.
    await context.exposeBinding(input, () => {
      this.round++
    })
    await context.addInitScript(timers, { binding, idle, input, short, placed: this.ignore.size > 0 })
  }

  started(request: Request): void {
    if (request.isNavigationRequest()) {
      try {
        this.loading.add(request.frame())
      } catch {
        // A new tab asks for its first document before it has a frame, and that document ends nothing.
      }
    }
    if (request.resourceType() === "fetch" || request.resourceType() === "xhr") {
      try {
        const frame = request.frame()
        this.heard.set(frame, (this.heard.get(frame) ?? 0) + 1)
      } catch {
        // A request of a worker has no frame, and its document does not count it.
      }
    }
    this.pending.add(request)
    this.lastActivity = Date.now()
  }

  finished(request: Request): void {
    this.pending.delete(request)
    this.holding.delete(request)
    this.lastActivity = Date.now()
  }

  touch(): void {
    this.lastActivity = Date.now()
  }

  serverStarted(ticket: object): void {
    this.serving.add(ticket)
    this.lastActivity = Date.now()
  }

  serverFinished(ticket: object): void {
    this.serving.delete(ticket)
    this.holding.delete(ticket)
    this.lastActivity = Date.now()
  }

  // An answer a step holds back is not waited for: a later step lets it go.
  held(ticket: object): void {
    this.holding.add(ticket)
  }

  released(ticket: object): void {
    this.holding.delete(ticket)
    this.lastActivity = Date.now()
  }

  // A frame's new document ends what the old one had in flight or armed, and no event says so.
  // Moving through the page's history keeps its document: no request asks for a new one.
  navigated(frame: Frame): void {
    if (!this.loading.delete(frame)) {
      return
    }
    for (const request of this.pending) {
      if (request.frame() === frame) {
        this.pending.delete(request)
        this.holding.delete(request)
        this.abandoned(request)
      }
    }
    this.timers.delete(frame)
    this.told.delete(frame)
    this.heard.delete(frame)
  }

  private armed(frame: Frame, id: number, delay: number, place?: string): void {
    const armed = this.timers.get(frame) ?? this.timers.set(frame, new Map()).get(frame)!
    armed.set(id, { at: Date.now(), due: Date.now() + delay })
    // Only the app's own scripts are read for their source map: a third party's is not fetched from the network.
    if (place && this.app && place.startsWith(`${this.app}/`)) {
      void this.forgetIfIgnored(frame, id, place)
    }
  }

  // Waited for until its package is known, so an ignored timer only shortens the wait once it is.
  private async forgetIfIgnored(frame: Frame, id: number, place: string): Promise<void> {
    const owner = await this.sources.packageAt(place)
    if (owner && this.ignore.has(owner)) {
      this.timers.get(frame)?.delete(id)
    }
  }

  // A timer is done before the page sends what it fired, so it counts as activity, unless it was past the horizon.
  private done(frame: Frame, id: number): void {
    const timer = this.timers.get(frame)?.get(id)
    this.timers.get(frame)?.delete(id)
    if (timer && timer.at <= this.until) {
      this.lastActivity = Date.now()
    }
  }

  act(type: string, text: string): void {
    if (type !== "Outcome") {
      this.step = type
    }
    if (type === "Action") {
      this.records.push({ seq: this.records.length, dir: "in", kind: "ui", name: text, step: type })
    }
  }

  sent(ticket: object, route: string, body: unknown): void {
    const record: Traced = { seq: this.records.length, dir: "out", kind: "http", name: route, body, step: this.step, round: this.round }
    this.records.push(record)
    this.asked.set(ticket, record)
  }

  answered(ticket: object, status: number, body: unknown): void {
    this.settled(ticket, status < 400 ? { answered: `HTTP ${status}` } : { error: refusal(status, body) })
  }

  abandoned(ticket: object): void {
    this.settled(ticket, { error: "no answer" })
  }

  // The first word stands: a page may leave on the answer's status, and its request then fails for the unread body.
  private settled(ticket: object, how: Pick<Traced, "answered" | "error">): void {
    Object.assign(this.asked.get(ticket) ?? {}, how)
    this.asked.delete(ticket)
  }

  // What the stand-ins are asked is answered once the pages are quiet, all of it at once: what
  // those answers make a page send is the next round, whichever of them the page read first.
  turn(ticket: object): Promise<void> {
    return new Promise((answer) => {
      this.queued.set(ticket, answer)
      if (!this.conducting) {
        void this.conduct()
      }
    })
  }

  private async conduct(): Promise<void> {
    this.conducting = true
    try {
      while (this.queued.size > 0) {
        const start = Date.now()
        await this.quieten(start + horizon, start + 5000, false, false)
        const round = [...this.queued.values()]
        this.queued.clear()
        this.round++
        round.forEach((answer) => answer())
      }
    } finally {
      this.conducting = false
    }
  }

  async settle(): Promise<void> {
    const start = Date.now()
    this.until = start + horizon
    try {
      await this.quieten(this.until, start + 5000, this.step === "Action", true)
    } finally {
      this.until = Infinity
    }
  }

  // The quiet is counted once the pages have run what they had queued: a page reads an
  // answer and renders it before it sends what the render asks for. Whatever happened
  // meanwhile is waited out the same way again. A step settling waits for the rounds too.
  private async quieten(until: number, deadline: number, acted: boolean, settling: boolean): Promise<void> {
    for (;;) {
      const before = this.lastActivity
      await this.idle(deadline)
      // A click returns before the page sends what it caused, so after an action the quiet is counted from now too.
      const since = acted ? Date.now() : 0
      while (this.busy(since, until, settling) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      if (this.lastActivity === before || Date.now() >= deadline) {
        return
      }
    }
  }

  private busy(since: number, until: number, settling: boolean): boolean {
    const outstanding = (ticket: object) => !this.holding.has(ticket) && (settling || !this.queued.has(ticket))
    // While the app's server waits on a stand-in, what the page asked of the app waits on the stand-in too.
    const waitsOnServer = (request: Request) => this.serving.size > 0 && new URL(request.url()).origin === this.app
    const sending = [...this.pending].some((request) => !waitsOnServer(request) && outstanding(request)) || [...this.serving].some(outstanding)
    return sending || this.waiting(until) || this.unheard() || Date.now() - Math.max(this.lastActivity, since) < quiet
  }

  // The browser tells of a request after the page has sent it, and a busy machine tells late.
  // A request that never reaches the network, refused before it is sent, is waited for no longer than `short`.
  private unheard(): boolean {
    const behind = [...this.told].some(([frame, told]) => !frame.isDetached() && (this.heard.get(frame) ?? 0) < told)
    if (!behind) {
      this.lagging = undefined
      return false
    }
    this.lagging ??= Date.now()
    return Date.now() - this.lagging < short
  }

  private waiting(until: number): boolean {
    const now = Date.now()
    for (const [frame, armed] of this.timers) {
      if (!frame.isDetached() && [...armed.values()].some((t) => t.at <= until && now <= t.due + late)) {
        return true
      }
    }
    return false
  }

  private async idle(deadline: number): Promise<void> {
    // A frame whose document the app's server is still rendering runs nothing until the server has its answers.
    const rendering = (frame: Frame) => this.serving.size > 0 && this.loading.has(frame)
    const frames = (this.context?.pages().flatMap((page) => page.frames()) ?? []).filter((frame) => !rendering(frame))
    const all = frames.map((frame) =>
      frame
        .evaluate((name) => (window as unknown as Record<string, (() => Promise<number>) | undefined>)[name]?.(), idle)
        .then((sent) => {
          if (typeof sent === "number") {
            this.told.set(frame, sent)
          }
        })
        .catch(() => {}),
    )
    await Promise.race([Promise.all(all), new Promise((resolve) => setTimeout(resolve, deadline - Date.now()))])
  }
}

// Runs in every document before the app. Tells the harness when a timer of up to `short`
// is armed through setTimeout as the app sees it, and when that timer is done: fired or
// cleared. What is put in setTimeout's place later, such as the test's clock, is watched
// the same way, and the timers it arms through the setTimeout it replaced are its own.
// An interval is never done, so it is not told, nor is a callback given as a string.
// A socket is told as such a timer until it opens: the frames its backend greets it with come with the opening.
// `window[idle]()` resolves once the main thread has run what it had queued: a message
// to itself, queued as a render's next slice is, twice comes back with nothing run
// before it. requestIdleCallback cannot say so, as Chrome holds it back after input.
// It resolves with how many fetches and XHRs the document has sent, for the harness to hear of each.
// The user's press, key or typing is told too; the page's own events are not trusted.
function timers({ binding, idle, input, short, placed }: { binding: string; idle: string; input: string; short: number; placed: boolean }): void {
  type Arm = (handler: TimerHandler, delay?: number, ...args: unknown[]) => number
  type Clear = (id?: number) => void
  // A tab may keep its window for the next document, and the script runs in it again.
  if (idle in window) {
    return
  }
  const scope = window as unknown as Record<string, unknown>
  const armed = new Set<number>()
  let telling = false
  const tell = (event: "armed" | "done", id: number, delay?: number, place?: string) => {
    const report = scope[binding] as ((event: string, id: number, delay?: number, place?: string) => Promise<void>) | undefined
    telling = true
    try {
      report?.(event, id, delay, place).catch(() => {})
    } finally {
      telling = false
    }
  }
  // This script runs as an anonymous one, so the first frame with an address is the code that armed the timer.
  const placeOf = (stack = "") => stack.match(/(https?:\/\/[^\s()]+:\d+:\d+)/)?.[1]
  // The function under `name` is wrapped, and so is whatever is put in its place later.
  const hook = <F extends Arm | Clear>(name: string, wrap: (fn: F) => F): (() => F) => {
    const ours = new WeakSet<F>()
    let current = scope[name] as F
    const take = (fn: F) => {
      current = ours.has(fn) ? fn : wrap(fn)
      ours.add(current)
    }
    take(current)
    Object.defineProperty(window, name, { configurable: true, enumerable: true, get: () => current, set: take })
    return () => current
  }
  const now = performance.now.bind(performance)
  const arming = hook<Arm>("setTimeout", (arm) => {
    const tracked: Arm = (handler, delay, ...args) => {
      const after = Number(delay) || 0
      if (telling || arming() !== tracked || typeof handler !== "function" || after > short) {
        return arm(handler, delay, ...args)
      }
      const id = arm(() => {
        armed.delete(id)
        try {
          handler.apply(window, args)
        } finally {
          tell("done", id)
        }
      }, delay)
      armed.add(id)
      tell("armed", id, after, placed ? placeOf(new Error().stack) : undefined)
      return id
    }
    return tracked
  })
  const untrack = (clear: Clear): Clear => (id) => {
    if (id !== undefined && armed.delete(id)) {
      tell("done", id)
    }
    clear(id)
  }
  hook<Clear>("clearTimeout", untrack)
  hook<Clear>("clearInterval", untrack)
  let sockets = 0
  window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      const id = --sockets
      tell("armed", id, short, placed ? placeOf(new Error().stack) : undefined)
      for (const type of ["open", "close", "error"]) {
        this.addEventListener(type, () => tell("done", id), { once: true })
      }
    }
  }
  let requests = 0
  const count = (url: string | URL) => {
    if (URL.parse(url, location.href)?.protocol.startsWith("http")) {
      requests += 1
    }
  }
  const fetching = window.fetch
  window.fetch = (resource, options) => {
    count(resource instanceof Request ? resource.url : resource)
    return fetching.call(window, resource, options)
  }
  const addresses = new WeakMap<XMLHttpRequest, string | URL>()
  const opening = XMLHttpRequest.prototype.open as (this: XMLHttpRequest, ...args: unknown[]) => void
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
    addresses.set(this, args[1] as string | URL)
    opening.apply(this, args)
  } as typeof XMLHttpRequest.prototype.open
  const sending = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    count(addresses.get(this) ?? "")
    sending.call(this, body)
  }
  Object.defineProperty(window, idle, {
    value: () =>
      new Promise<number>((resolve) => {
        const channel = new MessageChannel()
        let sent = now()
        let calm = 0
        channel.port1.onmessage = () => {
          calm = now() - sent < 2 ? calm + 1 : 0
          if (calm === 2) {
            channel.port1.close()
            resolve(requests)
          } else {
            sent = now()
            channel.port2.postMessage(0)
          }
        }
        channel.port2.postMessage(0)
      }),
  })
  for (const type of ["pointerdown", "keydown", "input"]) {
    window.addEventListener(
      type,
      (event) => {
        const acted = scope[input] as (() => Promise<void>) | undefined
        if (event.isTrusted) {
          acted?.().catch(() => {})
        }
      },
      true,
    )
  }
}
