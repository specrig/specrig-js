import http from "node:http"
import { expect, test } from "@playwright/test"
import type { AssetConfig } from "../src/config.js"
import { harness } from "../src/harness.js"

// Each config is a worker of its own, and workers run at once.
const port = 41800 + 2 * Number(process.env.TEST_PARALLEL_INDEX ?? 0)
const APP = `http://localhost:${port}`
const CDN = `http://localhost:${port + 1}`

const app = http.createServer((_, response) => {
  response.setHeader("content-type", "text/html")
  response.end(`<!doctype html><script src="${CDN}/library.js"></script>`)
})
const cdn = http.createServer((_, response) => {
  response.setHeader("content-type", "text/javascript")
  response.end("window.libraryLoaded = true")
})

const withAsset = (asset: Omit<AssetConfig, "origin"> = {}) =>
  harness({
    root: "/",
    service: "shop",
    backends: {},
    assets: { cdn: { origin: CDN, ...asset } },
    surface: { client: "HttpClient" },
  }).test

test.use({ baseURL: APP })

test.beforeAll(async () => {
  await new Promise<void>((done) => app.listen(new URL(APP).port, () => done()))
  await new Promise<void>((done) => cdn.listen(new URL(CDN).port, () => done()))
})

test.afterAll(async () => {
  await new Promise((done) => app.close(done))
  await new Promise((done) => cdn.close(done))
})

withAsset({ live: true })("a live asset is answered by its origin", async ({ page }) => {
  await page.goto(APP)
  expect(await page.evaluate(() => "libraryLoaded" in window)).toBe(true)
})

withAsset()("an asset that is not live is answered empty", async ({ page }) => {
  await page.goto(APP)
  expect(await page.evaluate(() => "libraryLoaded" in window)).toBe(false)
})

withAsset({ live: true, files: { "/library.js": { type: "text/javascript", body: "window.fakeLoaded = true" } } })(
  "an asset's file is answered in place of its origin, and is not recorded",
  async ({ page, edges }) => {
    await page.goto(APP)
    expect(await page.evaluate(() => ["fakeLoaded" in window, "libraryLoaded" in window])).toEqual([true, false])
    expect(edges.trace.records).toEqual([])
  },
)
