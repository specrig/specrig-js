import { mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { expect, test } from "@playwright/test"
import { build, caseTitle, encode, type Run } from "../src/flows.js"

test("an outline's row is the case of the outline's title filled from the row, whatever titles its test", () => {
  const feature = path.join(mkdtempSync(path.join(os.tmpdir(), "feature-")), "shop.feature")
  writeFileSync(
    feature,
    "Feature: The shop\n\n  Scenario Outline: The visitor buys <item>\n    When the visitor buys <item>\n\n" +
      "    # title-format: buying <item>\n    Examples:\n      | item |\n      | Tea  |\n",
  )
  expect(caseTitle(feature, 9)).toBe("The visitor buys Tea")
})

test("the record says first that it is specrig's", () => {
  expect(encode(build("shop", [])).split("\n").slice(1, 3)).toEqual(["specrig: flows/2", "service: shop"])
})

// The visitor opens the shop, and it asks for what each request names, in the round it was answered in.
const opening = (scenario: string, sends: [string, number][]): Run => ({
  feature: "shop.feature",
  scenario,
  records: [
    { seq: 0, dir: "in", kind: "ui", name: "the visitor opens the shop", step: "Action" },
    ...sends.map(([name, round], i) => ({ seq: i + 1, dir: "out" as const, kind: "http" as const, name, step: "Action", round })),
  ],
})

test("the requests of one round are one branch, whichever went first", () => {
  const doc = build("shop", [
    opening("Prices answer first", [["GET /prices", 0], ["GET /stock", 0], ["GET /cart", 1]]),
    opening("Stock answers first", [["GET /stock", 0], ["GET /prices", 0], ["GET /cart", 1]]),
  ])

  expect(doc.inputs[0].branches).toEqual([
    {
      sends: [{ together: [["http GET /prices"], ["http GET /stock"]] }, "http GET /cart"],
      cases: ["shop.feature: Prices answer first", "shop.feature: Stock answers first"],
    },
  ])
})

test("a request of a later round keeps its place", () => {
  const doc = build("shop", [opening("The cart is saved and read again", [["PUT /cart", 0], ["GET /cart", 1]])])

  expect(doc.inputs[0].branches.map((b) => b.sends)).toEqual([["http PUT /cart", "http GET /cart"]])
})
