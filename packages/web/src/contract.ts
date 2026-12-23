import { readFileSync } from "node:fs"
import path from "node:path"
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js"
import addFormats from "ajv-formats"
import YAML from "yaml"
import { type Route, route } from "./routes.js"

const verbs = ["get", "put", "post", "delete", "options", "head", "patch", "trace"]

type Operation = {
  requestBody?: { content?: Record<string, { schema?: unknown }> }
  responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>
}

type Schema = {
  $ref?: string
  allOf?: Schema[]
  anyOf?: Schema[]
  oneOf?: Schema[]
  properties?: Record<string, Schema>
  additionalProperties?: Schema | boolean
  items?: Schema | boolean
}

type Spot = { at: string; holder: Record<string, unknown>; key: string }

// What a stand-in may answer and what the app may send, by the backend's OpenAPI document.
export class Contract {
  private paths: Record<string, Record<string, Operation>>
  private ajv: Ajv2020
  private compiled = new Map<string, ValidateFunction>()
  private id: string
  private doc: unknown

  // failure names the schema of a 5xx, which a backend may answer on any route.
  constructor(
    file: string,
    private readonly backend: string,
    private readonly failure?: string,
  ) {
    const doc = YAML.parse(readFileSync(file, "utf8"))
    this.id = path.basename(file)
    this.doc = doc
    this.paths = doc.paths
    this.ajv = new Ajv2020({ strict: false, allErrors: true })
    addFormats(this.ajv)
    this.ajv.addSchema({ ...doc, $id: this.id })
  }

  private pointer(...parts: string[]): string {
    return `${this.id}#/${parts.map((p) => p.replace(/~/g, "~0").replace(/\//g, "~1")).join("/")}`
  }

  // The template with the most constant segments wins: /customers/contracts/unit over /customers/contracts/{contractId}.
  private template(method: string, requestPath: string): string | undefined {
    const wanted = requestPath.split("/")
    let best: { template: string; literal: number } | undefined
    for (const [template, operations] of Object.entries(this.paths)) {
      const segments = template.split("/")
      if (!operations[method] || segments.length !== wanted.length) {
        continue
      }
      if (!segments.every((s, i) => s.startsWith("{") || s === wanted[i])) {
        continue
      }
      const literal = segments.filter((s) => !s.startsWith("{")).length
      if (!best || literal > best.literal) {
        best = { template, literal }
      }
    }
    return best?.template
  }

  routes(): Route[] {
    return Object.entries(this.paths).flatMap(([template, operations]) =>
      Object.keys(operations)
        .filter((method) => verbs.includes(method))
        .map((method) => route(`${method} ${template}`)),
    )
  }

  // A request is named as the route that takes it, so that it meets the backend's input of the same name.
  name(method: string, requestPath: string): string {
    return `${method} ${this.template(method.toLowerCase(), requestPath) ?? requestPath}`
  }

  private validate(ref: string, value: unknown): string[] {
    let check = this.compiled.get(ref)
    if (!check) {
      check = this.ajv.compile({ $ref: ref })
      this.compiled.set(ref, check)
    }
    return check(value) ? [] : (check.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`)
  }

  request(method: string, requestPath: string, body: unknown): string[] {
    const verb = method.toLowerCase()
    const template = this.template(verb, requestPath)
    const operation = template && this.paths[template][verb]
    if (!template || !operation) {
      return [`${method} ${requestPath}: ${this.backend} serves no such route`]
    }
    if (body === undefined || !operation.requestBody?.content?.["application/json"]?.schema) {
      return []
    }
    return this.validate(this.pointer("paths", template, verb, "requestBody", "content", "application/json", "schema"), body).map(
      (e) => `${method} ${requestPath} request body: ${e}`,
    )
  }

  // What the answer has and may go without: `orders[].courier null`, `orders[].courier.phone absent`.
  spare(method: string, requestPath: string, status: number, body: unknown): string[] {
    const at = new Map<string, Spot[]>()
    const bare = structuredClone(body)
    for (const spot of this.spots(this.answered(method, requestPath, status), bare)) {
      at.set(spot.at, [...(at.get(spot.at) ?? []), spot])
    }
    if (at.size === 0 || this.response(method, requestPath, status, bare).length > 0) {
      return []
    }
    return [...at].flatMap(([name, spots]) =>
      ["absent", "null"]
        // An answer may list thousands: the first few say what the rest may do.
        .filter((how) => spots.slice(0, 10).some((spot) => this.goes(spot, how, method, requestPath, status, bare, true)))
        .map((how) => `${name} ${how}`),
    )
  }

  // The answer with the field gone wherever it may be, and nothing where it may be nowhere.
  without(method: string, requestPath: string, status: number, body: unknown, field: string): unknown {
    const bare = structuredClone(body)
    const how = field.slice(field.lastIndexOf(" ") + 1)
    const spots = [...this.spots(this.answered(method, requestPath, status), bare)].filter((spot) => `${spot.at} ${how}` === field)
    const gone = spots.filter((spot) => this.goes(spot, how, method, requestPath, status, bare, false))
    return gone.length > 0 ? bare : undefined
  }

  private goes({ holder, key }: Spot, how: string, method: string, requestPath: string, status: number, body: unknown, back: boolean): boolean {
    const had = holder[key]
    if (how === "null" && had === null) {
      return false
    }
    if (how === "null") {
      holder[key] = null
    } else {
      delete holder[key]
    }
    const may = this.response(method, requestPath, status, body).length === 0
    if (back || !may) {
      holder[key] = had
    }
    return may
  }

  private answered(method: string, requestPath: string, status: number): Schema[] {
    const template = this.template(method.toLowerCase(), requestPath)
    const documented = status < 300 && template && this.paths[template][method.toLowerCase()].responses?.[String(status)]
    const schema = documented && documented.content?.["application/json"]?.schema
    return schema ? [schema as Schema] : []
  }

  // Every field of the value the contract names, with the object that holds it.
  private *spots(schemas: Schema[], value: unknown, at = ""): Generator<Spot> {
    if (typeof value !== "object" || value === null) {
      return
    }
    const all = this.whole(schemas)
    const under = (pick: (schema: Schema) => Schema | boolean | undefined) => all.map(pick).filter((s) => typeof s === "object")
    if (Array.isArray(value)) {
      const items = under((schema) => schema.items)
      for (const item of value) {
        yield* this.spots(items, item, `${at}[]`)
      }
      return
    }
    const holder = value as Record<string, unknown>
    for (const key of Object.keys(holder)) {
      const named = under((schema) => schema.properties?.[key])
      const name = [at, named.length > 0 ? key : "*"].filter(Boolean).join(".")
      if (named.length > 0) {
        yield { at: name, holder, key }
      }
      yield* this.spots(named.length > 0 ? named : under((schema) => schema.additionalProperties), holder[key], name)
    }
  }

  private whole(schemas: Schema[], seen = new Set<Schema>()): Schema[] {
    for (const schema of schemas) {
      if (!seen.has(schema)) {
        seen.add(schema)
        this.whole([...this.referred(schema.$ref), ...(schema.allOf ?? []), ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])], seen)
      }
    }
    return [...seen]
  }

  private referred(ref?: string): Schema[] {
    if (!ref?.startsWith("#/")) {
      return []
    }
    const parts = ref.slice(2).split("/").map((part) => decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~"))
    const found = parts.reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], this.doc)
    return found ? [found as Schema] : []
  }

  response(method: string, requestPath: string, status: number, body: unknown): string[] {
    const verb = method.toLowerCase()
    const template = this.template(verb, requestPath)
    const operation = template && this.paths[template][verb]
    if (!template || !operation) {
      return []
    }
    const where = `${method} ${requestPath} answered ${status}`
    const documented = operation.responses?.[String(status)]
    if (!documented) {
      if (status >= 500 && this.failure) {
        return this.validate(this.pointer("components", "schemas", this.failure), body).map((e) => `${where}: ${e}`)
      }
      return [`${where}: ${this.backend} does not answer ${status} here`]
    }
    if (!documented.content?.["application/json"]?.schema) {
      return []
    }
    return this.validate(this.pointer("paths", template, verb, "responses", String(status), "content", "application/json", "schema"), body).map(
      (e) => `${where}: ${e}`,
    )
  }
}
