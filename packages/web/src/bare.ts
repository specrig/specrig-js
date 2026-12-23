import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { BrowserContext, TestInfo } from "@playwright/test"
import type { Contract } from "./contract.js"

type Field = { request: string; field: string }

const shown = /\b(?:undefined|null|NaN|Invalid Date)\b|\[object \w+\]/
const asked = /(?:^|[/=])(?:undefined|null|NaN)(?=$|[/&])/
const thrown = /\b(?:Type|Reference|Range)Error\b/

// "What a suite does with bare answers", in the protocol's cells.md.
export const barely = (): string | undefined => process.env.SPECRIG_BARE || undefined

export class Bare {
  private readonly fields = new Map<string, Field>()
  private readonly broke = new Set<string>()
  private tried = false

  private constructor(
    private readonly at: string,
    private readonly id: string,
    private readonly gone?: Field,
  ) {}

  static of(testInfo: TestInfo): Bare | undefined {
    const at = barely()
    if (!at) {
      return undefined
    }
    const file = path.join(at, "plan.json")
    const plan = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, Field>) : undefined
    const gone = plan?.[testInfo.testId]
    testInfo.skip(plan !== undefined && !gone, "no field is left to answer it without")
    return new Bare(at, testInfo.testId, gone)
  }

  answer(contract: Contract, method: string, requestPath: string, status: number, body: unknown): unknown {
    const request = contract.name(method, requestPath)
    if (!this.gone) {
      for (const field of contract.spare(method, requestPath, status, body)) {
        this.fields.set(`${request} ${field}`, { request, field })
      }
      return body
    }
    const without = this.gone.request === request ? contract.without(method, requestPath, status, body, this.gone.field) : undefined
    this.tried ||= without !== undefined
    return without ?? body
  }

  asked(method: string, url: URL): void {
    if (asked.test(url.pathname) || asked.test(url.search.slice(1))) {
      this.broke.add(`asks ${method} ${url.pathname}${url.search}`)
    }
  }

  watch(context: BrowserContext, app: string): void {
    const says = (text: string) => text.split("\n")[0].slice(0, 200)
    context.on("weberror", (error) => {
      const thrown = error.error() as Error | string
      this.broke.add(`throws ${says(typeof thrown === "string" ? thrown : thrown.message)}`)
    })
    context.on("console", (message) => {
      if (message.type() === "error" && thrown.test(message.text())) {
        this.broke.add(`logs ${says(message.text())}`)
      }
    })
    context.on("response", (response) => {
      const url = new URL(response.url())
      if (url.origin === app && response.status() >= 500) {
        this.broke.add(`the app's server answers ${response.status()} to ${response.request().method()} ${url.pathname}`)
      }
    })
  }

  async look(context: BrowserContext): Promise<void> {
    for (const page of context.pages()) {
      // A page held by a dialog answers nothing until a step closes it.
      const text = await Promise.race([
        page.evaluate(() => document.body?.innerText ?? "").catch(() => ""),
        new Promise<string>((done) => setTimeout(done, 1000, "")),
      ])
      for (const line of text.split("\n").filter((line) => shown.test(line))) {
        this.broke.add(`shows ${line.trim().slice(0, 200)}`)
      }
    }
  }

  async tell(context: BrowserContext, of: { feature: string; scenario: string }): Promise<void> {
    await this.look(context)
    const told = { case: this.id, title: `${of.feature}: ${of.scenario}`, fields: [...this.fields.values()], tried: this.tried, broke: [...this.broke] }
    writeFileSync(path.join(this.at, `${this.id}.json`), JSON.stringify(told))
  }
}
