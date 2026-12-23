import path from "node:path"
import { expect, test } from "@playwright/test"
import { Contract } from "../src/contract.js"

const file = path.join(import.meta.dirname, "fixtures", "shop.yaml")
const shop = new Contract(file, "shop", "Error")

test("an answer the backend can give passes", () => {
  expect(shop.response("GET", "/items/1", 404, { code: 404, message: "not found" })).toEqual([])
})

test("an answer in another shape than the contract's is refused", () => {
  expect(shop.response("GET", "/items/1", 404, { code: "not_found" })).not.toEqual([])
})

test("a status the route does not answer is refused, a failure of the server is not", () => {
  expect(shop.response("GET", "/items/1", 418, {})).toEqual(["GET /items/1 answered 418: shop does not answer 418 here"])
  expect(shop.response("GET", "/items/1", 503, { code: 503, message: "unavailable" })).toEqual([])
  expect(shop.response("GET", "/items/1", 503, { reason: "unavailable" })).not.toEqual([])
})

test("without a failure schema a failure the route does not document is refused", () => {
  expect(new Contract(file, "shop").response("GET", "/items/1", 503, { code: 503, message: "x" })).not.toEqual([])
})

test("a request body the backend would not accept is refused", () => {
  expect(shop.request("POST", "/items/new", { count: 1 })).not.toEqual([])
  expect(shop.request("POST", "/items/new", { name: "box", count: 1 })).toEqual([])
})

test("a route the backend does not serve is refused", () => {
  expect(shop.request("DELETE", "/items/1", undefined)).toEqual(["DELETE /items/1: shop serves no such route"])
})

test("the template with the most constant segments takes the request", () => {
  expect(shop.response("GET", "/items/new", 200, { draft: true })).toEqual([])
  expect(shop.response("GET", "/items/new", 200, { id: "new" })).not.toEqual([])
})

const orders = {
  total: 1,
  extra: "the contract names no such field",
  orders: [
    { id: "1", courier: { name: "Ann", phone: "1" }, notes: { "2026-12-23": { text: "late" } }, parent: { id: "0", courier: null, notes: {} } },
    { id: "2", courier: null, notes: {} },
  ],
}

test("the fields an answer may lack are those it has and its contract lets it go without", () => {
  expect(shop.spare("GET", "/orders", 200, orders)).toEqual([
    "orders[].courier null",
    "orders[].courier.phone absent",
    "orders[].notes.*.text absent",
    "orders[].parent absent",
  ])
  expect(shop.spare("GET", "/items/1", 404, { code: 404, message: "not found", type: "item_is_not_found" }), "a refusal").toEqual([])
  expect(shop.spare("GET", "/items/1", 200, { id: 1 }), "an answer the contract refuses").toEqual([])
  expect(shop.spare("GET", "/orders", 200, "a page")).toEqual([])
})

test("an answer goes without the field wherever it has it, and stays as the step gave it", () => {
  const given = structuredClone(orders)

  expect(shop.without("GET", "/orders", 200, given, "orders[].courier null")).toEqual({
    ...orders,
    orders: [{ ...orders.orders[0], courier: null }, orders.orders[1]],
  })
  expect(shop.without("GET", "/orders", 200, given, "orders[].parent absent")).toEqual({
    ...orders,
    orders: [{ id: "1", courier: orders.orders[0].courier, notes: orders.orders[0].notes }, orders.orders[1]],
  })
  expect(shop.without("GET", "/orders", 200, given, "orders[].gift absent")).toBeUndefined()
  expect(given).toEqual(orders)
})

test("a field goes from those of a list that may lack it, and stays with the others", () => {
  const deliveries = [{ by: "post", phone: "1" }, { by: "courier", phone: "2" }]
  expect(shop.without("GET", "/deliveries", 200, deliveries, "[].phone absent")).toEqual([{ by: "post" }, { by: "courier", phone: "2" }])
})
