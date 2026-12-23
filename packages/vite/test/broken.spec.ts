import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { expect, test } from "@playwright/test"
import harness from "./app/harness.config.js"
import { webServer } from "../src/playwright.js"

const app = path.join(import.meta.dirname, "app")
const main = path.join(app, "src", "main.ts")

function build(text?: string) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "broken-")))
  const at = path.join(dir, "break")
  mkdirSync(at)
  if (text !== undefined) {
    writeFileSync(path.join(at, "main.ts"), text)
  }
  writeFileSync(path.join(at, "overlay.json"), JSON.stringify({ Replace: text === undefined ? {} : { [main]: path.join(at, "main.ts") } }))
  process.env.SPECRIG_BREAK = at
  try {
    const { env, reuseExistingServer } = webServer(harness)
    const { status } = spawnSync("npx", ["vite", "build", "--outDir", path.join(dir, "dist")], { cwd: app, env: { ...process.env, ...env }, encoding: "utf8" })
    const assets = path.join(dir, "dist", "assets")
    const js = existsSync(assets) ? readdirSync(assets).map((name) => readFileSync(path.join(assets, name), "utf8")).join("\n") : ""
    return { status, js, taken: existsSync(path.join(at, "taken")), reuseExistingServer }
  } finally {
    delete process.env.SPECRIG_BREAK
  }
}

test("the app is built with the text given in place of a file, on a server of the run's own", () => {
  const source = readFileSync(main, "utf8")

  expect(build(source.replace('"Loading"', '"Broken"'))).toEqual({ status: 0, js: expect.stringContaining("Broken"), taken: true, reuseExistingServer: false })
  expect(readFileSync(main, "utf8")).toBe(source)
})

test("a text the app does not build with is not taken", () => {
  expect(build("const = 1\n")).toMatchObject({ js: "", taken: false })
})

test("with nothing broken the app is built as it is", () => {
  expect(build()).toMatchObject({ status: 0, js: expect.stringContaining("Loading"), taken: true })
})
