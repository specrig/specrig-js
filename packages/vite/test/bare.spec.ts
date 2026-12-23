import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { expect, test } from "@playwright/test"

const app = path.join(import.meta.dirname, "app")
const flows = path.join(app, "tests", "flows.yaml")
const locks = path.join(app, "node_modules", ".vite", "lock")
const note = { request: "GET /items", field: "[].note absent" }

function suite(plan?: object) {
  const at = realpathSync(mkdtempSync(path.join(os.tmpdir(), "bare-")))
  if (plan) {
    writeFileSync(path.join(at, "plan.json"), JSON.stringify(plan))
  }
  // By this variable playwright-bdd takes a run for a worker of the run around it.
  const { TEST_WORKER_INDEX: _, ...env } = process.env
  const run = (...args: string[]) => spawnSync("npx", args, { cwd: app, env: { ...env, SPECRIG_BARE: at }, encoding: "utf8" })
  run("bddgen")
  const { status, stdout, stderr } = run("playwright", "test")
  const told = readdirSync(at).filter((name) => name.endsWith(".json") && name !== "plan.json")
  return { status, said: stdout + stderr, told: told.map((name) => JSON.parse(readFileSync(path.join(at, name), "utf8"))), recorded: readdirSync(at).includes("flows.yaml") }
}

test("an app's suite tells what its answers may lack, and runs a case without the field it is given", () => {
  test.setTimeout(120_000)
  const before = readFileSync(flows, "utf8")

  const whole = suite()

  expect(whole.status, whole.said).toBe(0)
  expect(whole.told.map((c) => c.title).sort()).toEqual([
    "shop.feature: The visitor goes to the help pages",
    "shop.feature: The visitor sees the shop loading until it answers",
    "shop.feature: The visitor sees what the shop sells, under the shop's name",
  ])
  expect(whole.told).toEqual(whole.told.map(({ case: id, title }) => ({ case: id, title, fields: [note], tried: false, broke: [] })))
  expect(whole.recorded).toBe(true)
  expect(existsSync(locks) ? readdirSync(locks) : [], "a lock the next run could take for a server").toEqual([])

  const { case: id, title } = whole.told[0]
  const short = suite({ [id]: note })

  expect(short.status, short.said).toBe(0)
  expect(short.told).toEqual([{ case: id, title, fields: [], tried: true, broke: [] }])
  expect(readFileSync(flows, "utf8")).toBe(before)
})
