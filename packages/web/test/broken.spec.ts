import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { expect, test } from "@playwright/test"
import type { FullConfig, TestCase, TestResult } from "@playwright/test/reporter"
import { brokenEnv } from "../src/break.js"
import FlowsReporter from "../src/reporter.js"

function app(files: Record<string, string>, broken: Record<string, string> = {}) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "broken-")))
  const at = path.join(dir, "break")
  mkdirSync(at)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), text)
  }
  const replace: Record<string, string> = {}
  for (const [name, text] of Object.entries(broken)) {
    replace[path.join(dir, name)] = path.join(at, path.basename(name))
    writeFileSync(replace[path.join(dir, name)], text)
  }
  writeFileSync(path.join(at, "overlay.json"), JSON.stringify({ Replace: replace }))
  return { dir, at, taken: () => existsSync(path.join(at, "taken")) }
}

function under<T>(at: string, act: () => T, how = "SPECRIG_BREAK"): T {
  process.env[how] = at
  try {
    return act()
  } finally {
    delete process.env[how]
  }
}

function node(dir: string, at: string, ...args: string[]) {
  const env = under(at, () => ({ ...process.env, ...brokenEnv() }))
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { cwd: dir, env, encoding: "utf8" })
  return { status, out: stdout.trim(), stderr }
}

for (const [kind, name, text] of [
  ["a module", "price.mjs", "export const price = () => 3\n"],
  ["a CommonJS module", "price.cjs", "exports.price = () => 3\n"],
  ["a TypeScript module", "price.mts", "export const price = (): number => 3\n"],
] as const) {
  test(`${kind} of a server is loaded with the text given in its place, and the file stays`, () => {
    const shop = app(
      { "server.mjs": `import { price } from "./${name}"\nconsole.log(String(price()))\n`, [name]: text },
      { [name]: text.replace("3", "4") },
    )

    expect(node(shop.dir, shop.at, "server.mjs")).toMatchObject({ status: 0, out: "4" })
    expect(shop.taken()).toBe(true)
    expect(readFileSync(path.join(shop.dir, name), "utf8")).toBe(text)
  })
}

test("a text that does not parse is not taken", () => {
  const shop = app({ "server.mjs": 'import "./price.mjs"\n', "price.mjs": "export const price = 3\n" }, { "price.mjs": "export const price = = 3\n" })

  expect(node(shop.dir, shop.at, "server.mjs").status).not.toBe(0)
  expect(shop.taken()).toBe(false)
})

test("with nothing broken the app runs as it is, and says it would take a break", () => {
  const shop = app({ "server.mjs": 'import { price } from "./price.mjs"\nconsole.log(String(price))\n', "price.mjs": "export const price = 3\n" })

  expect(node(shop.dir, shop.at, "server.mjs")).toMatchObject({ status: 0, out: "3" })
  expect(shop.taken()).toBe(true)
})

test("a file nothing loads is not taken", () => {
  const shop = app({ "server.mjs": "console.log('1')\n", "price.mjs": "" }, { "price.mjs": "throw new Error()\n" })

  expect(node(shop.dir, shop.at, "server.mjs")).toMatchObject({ status: 0, out: "1" })
  expect(shop.taken()).toBe(false)
})

test("Rollup is given the text before any plugin of the app's, and it is taken once the build is written", () => {
  const shop = app(
    {
      "node_modules/rollup/package.json": '{ "name": "rollup", "type": "module", "exports": "./dist/es/rollup.js" }',
      "node_modules/rollup/dist/es/rollup.js": 'export const VERSION = "4"\nexport const rollup = (options) => options.plugins\n',
      "build.mjs": `
import { existsSync } from "node:fs"
import { rollup, VERSION } from "rollup"
const [first, ...own] = rollup({ plugins: ["own"] }).flat()
const at = (file) => first.load(process.cwd() + "/" + file)
const before = [at("src/other.ts"), at("src/price.ts"), at("src/price.ts?raw"), existsSync("break/taken")]
first.renderStart()
console.log(JSON.stringify([VERSION, ...own, ...before]))
`,
      "src/price.ts": "export const price = 3\n",
    },
    { "src/price.ts": "export const price = 4\n" },
  )

  const { out, stderr } = node(shop.dir, shop.at, "build.mjs")

  expect(out && JSON.parse(out), stderr).toEqual(["4", "own", null, "export const price = 4\n", null, false])
  expect(shop.taken()).toBe(true)
})

test("no break leaves the app's environment alone", () => {
  expect(brokenEnv()).toEqual({})
})

for (const how of ["SPECRIG_BREAK", "SPECRIG_BARE"]) test(`a run under ${how} leaves tests/flows.yaml alone and records itself beside it`, async () => {
  const shop = app({ "tests/flows.yaml": "as it was\n" })
  const reporter = new FlowsReporter({ service: "shop" })
  const argv = process.argv
  process.argv = ["node", "playwright", "test"]
  try {
    reporter.onBegin({ configFile: path.join(shop.dir, "playwright.config.ts"), rootDir: shop.dir } as FullConfig)
  } finally {
    process.argv = argv
  }
  const run = { feature: "The shop", scenario: "The visitor looks", records: [] }
  reporter.onTestEnd({} as TestCase, { attachments: [{ name: "flows-trace", body: Buffer.from(JSON.stringify(run)) }] } as unknown as TestResult)

  await under(shop.at, () => reporter.onEnd(), how)

  expect(readFileSync(path.join(shop.dir, "tests", "flows.yaml"), "utf8")).toBe("as it was\n")
  expect(readFileSync(path.join(shop.at, "flows.yaml"), "utf8")).toContain("specrig: flows/2\nservice: shop\n")
})
