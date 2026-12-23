import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { FullConfig, Reporter, TestCase, TestResult } from "@playwright/test/reporter"
import { barely } from "./bare.js"
import { broken } from "./break.js"
import { build, encode, type Run } from "./flows.js"

// A narrowed run saw part of the app, and its record would lose the rest.
const narrowing = ["--grep", "-g", "--grep-invert", "--project", "--last-failed", "--only-changed", "--shard"]
const valued = ["-c", "--config", "-j", "--workers", "--reporter", "--retries", "--timeout", "--global-timeout", "--output", "--repeat-each", "--max-failures", "--trace", "--tsconfig", "--browser"]

export function narrowed(argv: string[]): boolean {
  const args = argv.slice(argv.indexOf("test") + 1)
  for (let i = 0; i < args.length; i++) {
    if (narrowing.some((n) => args[i] === n || args[i].startsWith(`${n}=`))) {
      return true
    }
    if (valued.includes(args[i])) {
      i++
    } else if (!args[i].startsWith("-")) {
      return true
    }
  }
  return false
}

// A failing run is recorded too: what it saw is true of it, and the passing run after it records that.
export default class FlowsReporter implements Reporter {
  private runs: Run[] = []
  private whole = true
  private root = process.cwd()

  constructor(private readonly options: { service: string }) {}

  onBegin(config: FullConfig): void {
    this.whole = !narrowed(process.argv)
    this.root = config.configFile ? path.dirname(config.configFile) : config.rootDir
  }

  onTestEnd(_test: TestCase, result: TestResult): void {
    const trace = result.attachments.find((a) => a.name === "flows-trace")
    if (trace?.body) {
      this.runs.push(JSON.parse(trace.body.toString()) as Run)
    }
  }

  async onEnd(): Promise<void> {
    if (!this.whole) {
      return
    }
    const record = path.join(broken() ?? barely() ?? path.join(this.root, "tests"), "flows.yaml")
    const body = encode(build(this.options.service, this.runs))
    if (!existsSync(record) || readFileSync(record, "utf8") !== body) {
      mkdirSync(path.dirname(record), { recursive: true })
      writeFileSync(record, body)
    }
  }
}
