import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { type BrowserContext, expect, test, type TestInfo } from "@playwright/test"
import { Backend } from "../src/backend.js"
import { Bare } from "../src/bare.js"
import { Contract } from "../src/contract.js"
import { Trace } from "../src/trace.js"

const contract = new Contract(path.join(import.meta.dirname, "fixtures", "shop.yaml"), "shop", "Error")
const orders = { total: 1, orders: [{ id: "1", courier: { name: "Ann" }, notes: {} }] }

const app = http.createServer((request, response) => {
  response.setHeader("content-type", "text/html")
  response.statusCode = request.url === "/broken" ? 500 : 200
  response.end("<!doctype html><main></main>")
})
test.beforeAll(() => new Promise<void>((done) => app.listen(0, () => done())))
test.afterAll(() => new Promise((done) => app.close(done)))
const address = () => `http://localhost:${(app.address() as { port: number }).port}`

function run(plan?: object) {
  const at = realpathSync(mkdtempSync(path.join(os.tmpdir(), "bare-")))
  if (plan) {
    writeFileSync(path.join(at, "plan.json"), JSON.stringify(plan))
  }
  const skipped: string[] = []
  const of = (testId: string) => {
    process.env.SPECRIG_BARE = at
    try {
      return Bare.of({ testId, skip: (when: boolean, why: string) => when && skipped.push(why) } as unknown as TestInfo)
    } finally {
      delete process.env.SPECRIG_BARE
    }
  }
  const told = () => readdirSync(at).filter((f) => f !== "plan.json").map((f) => JSON.parse(readFileSync(path.join(at, f), "utf8")))
  return { of, told, skipped }
}

async function asked(backend: Backend, url = "https://api.shop.test/orders") {
  let answer: unknown
  await backend.take({
    from: "page", method: "GET", url: new URL(url), body: null, ticket: {},
    fulfill: async ({ json }) => void (answer = json), drop: async () => {}, gaveUp: () => false,
  })
  return answer
}

const backend = (bare?: Bare) => {
  const shop = new Backend(new Trace(), contract, undefined, bare)
  shop.reply("GET", "/orders", 200, orders)
  return shop
}

test("without SPECRIG_BARE nothing is watched", () => {
  expect(Bare.of({ testId: "1" } as TestInfo)).toBeUndefined()
})

test("with no plan a case is answered as its steps say, and tells which fields its answers may lack", async ({ context }) => {
  const { of, told } = run()
  const bare = of("a")!

  expect(await asked(backend(bare))).toEqual(orders)
  await bare.tell(context, { feature: "orders.feature", scenario: "The orders are listed" })

  expect(told()).toEqual([
    { case: "a", title: "orders.feature: The orders are listed", fields: [{ request: "GET /orders", field: "orders[].courier null" }], tried: false, broke: [] },
  ])
})

test("a case is answered without the field the plan has for it, and one the plan has nothing for is skipped", async ({ context }) => {
  const { of, told, skipped } = run({ a: { request: "GET /orders", field: "orders[].courier null" } })
  const bare = of("a")!
  const shop = backend(bare)

  expect(await asked(shop)).toEqual({ total: 1, orders: [{ id: "1", courier: null, notes: {} }] })
  expect(shop.violations).toEqual([])
  await bare.tell(context, { feature: "orders.feature", scenario: "The orders are listed" })

  expect(told()).toMatchObject([{ case: "a", tried: true, broke: [] }])
  expect(skipped).toEqual([])
  of("b")
  expect(skipped).toHaveLength(1)
})

test("a field of another request stays, and the case is not told as tried", async ({ context }) => {
  const { of, told } = run({ a: { request: "GET /items/{id}", field: "orders[].courier null" } })
  const bare = of("a")!

  expect(await asked(backend(bare))).toEqual(orders)
  await bare.tell(context, { feature: "orders.feature", scenario: "The orders are listed" })

  expect(told()).toMatchObject([{ case: "a", tried: false }])
})

test.describe("what breaks an app", () => {
  async function broke(context: BrowserContext, act: (bare: Bare) => Promise<unknown>, app = address()): Promise<string[]> {
    const { of, told } = run()
    const bare = of("a")!
    bare.watch(context, app)
    await act(bare)
    await bare.tell(context, { feature: "f", scenario: "s" })
    return told()[0].broke
  }
  const page = (context: BrowserContext, script: string) => async () => {
    const page = await context.newPage()
    await page.goto(address())
    await page.evaluate(script)
  }

  for (const [what, script, says] of [
    ["an exception nobody caught", "setTimeout(() => null.name)", ["throws Cannot read properties of null (reading 'name')"]],
    ["an exception the app logged", "try { undefined.name } catch (e) { console.error('failed', e) }", [expect.stringMatching(/^logs failed TypeError: Cannot read properties of undefined/)]],
    ["a missing value on the screen", "document.body.innerText = 'Courier: undefined\\nTotal: NaN\\nAnn'", ["shows Courier: undefined", "shows Total: NaN"]],
    ["an object on the screen", "document.body.innerText = 'To [object Object]'", ["shows To [object Object]"]],
    ["a word that only has null in it, and an error the app foresaw", "document.body.innerText = 'nullable, annulled'; console.error('order 7 is not found')", []],
  ] as [string, string, unknown[]][]) {
    test(what, async ({ context }) => {
      expect(await broke(context, page(context, script))).toEqual(says)
    })
  }

  test("a value gone by the end of the case", async ({ context }) => {
    const seen = await broke(context, async (bare) => {
      await page(context, "document.body.innerText = 'NaN'")()
      await bare.look(context)
      await context.pages()[0].evaluate("document.body.innerText = 'Ann'")
    })
    expect(seen).toEqual(["shows NaN"])
  })

  test("a page held by a dialog a step is to close is not waited for", async ({ context }) => {
    const seen = await broke(context, async (bare) => {
      const page = await context.newPage()
      await page.goto(address())
      const opened = page.waitForEvent("dialog")
      await page.evaluate("setTimeout(() => confirm('Delete it?'))")
      const dialog = await opened
      const began = Date.now()
      await bare.look(context)
      expect(Date.now() - began).toBeLessThan(5000)
      await dialog.accept()
    })
    expect(seen).toEqual([])
  })

  test("a request that names a missing value", async ({ context }) => {
    const seen = await broke(context, async (bare) => {
      await asked(backend(bare), "https://api.shop.test/orders/undefined?of=null&name=Nullman")
    })
    expect(seen).toEqual(["asks GET /orders/undefined?of=null&name=Nullman"])
  })

  test("a page the app's server failed to render", async ({ context }) => {
    const seen = await broke(context, async () => (await context.newPage()).goto(`${address()}/broken`))
    expect(seen).toEqual(["the app's server answers 500 to GET /broken"])
    expect(await broke(context, async () => (await context.newPage()).goto(`${address()}/broken`), "http://shop.test"), "a server that is not the app's").toEqual([])
  })
})
