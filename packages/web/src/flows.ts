import { readFileSync } from "node:fs"
import { generateMessages } from "@cucumber/gherkin"
import { IdGenerator, SourceMediaType } from "@cucumber/messages"
import YAML from "yaml"

export type Traced = {
  seq: number
  dir: "in" | "out"
  kind: "ui" | "http"
  name: string
  body?: unknown
  answered?: string
  error?: string
  step: string
  round?: number
}

export type Run = { feature: string; scenario: string; records: Traced[] }

// The case at a line of a feature, named as gherkin names it: an outline's row by its title filled from the row.
export function caseTitle(feature: string, line: number): string | undefined {
  const parsed = generateMessages(readFileSync(feature, "utf8"), feature, SourceMediaType.TEXT_X_CUCUMBER_GHERKIN_PLAIN, {
    includePickles: true,
    newId: IdGenerator.incrementing(),
  })
  return parsed.find((e) => e.pickle?.location?.line === line)?.pickle?.name
}

// A message sent, or the sequences that ran side by side.
export type Send = string | { together: Send[][] }
type Branch = { sends?: Send[]; sent?: Record<string, string[]>; cases: string[] }
type Input = { message: string; branches: Branch[] }
type Output = { message: string; fields?: string[]; answers?: string[] }
export type Doc = { specrig: string; service: string; inputs: Input[]; outputs?: Output[] }

const format = "flows/2"

const header = "# Generated from the component suite by specrig: every whole run rewrites it.\n"

const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function leafPaths(body: unknown, into: Set<string>, prefix = ""): void {
  if (body === null || body === undefined) {
    return
  }
  if (Array.isArray(body)) {
    body.forEach((child) => leafPaths(child, into, `${prefix}[]`))
  } else if (typeof body === "object") {
    for (const [k, child] of Object.entries(body)) {
      leafPaths(child, into, prefix ? `${prefix}.${k}` : k)
    }
  } else if (prefix) {
    into.add(prefix)
  }
}

const spell = (sends: Send[]): string =>
  sends.map((s) => (typeof s === "string" ? s : `[${s.together.map(spell).join(" & ")}]`)).join(", ")

// Sequences that ran side by side, each written once in the order of its spelling; one left alone is just itself.
function together(branches: Send[][]): Send[] {
  const by = new Map(branches.map((b) => [spell(b), b]))
  if (by.size < 2) {
    return branches[0] ?? []
  }
  return [{ together: [...by.keys()].sort(byBytes).map((k) => by.get(k)!) }]
}

// The requests of one round went out in an order of chance: a page sends them as the answers of the round before come in.
function settled(sends: Traced[]): Send[] {
  const out: Send[] = []
  for (let i = 0; i < sends.length; ) {
    let j = i + 1
    while (j < sends.length && sends[i].round !== undefined && sends[j].round === sends[i].round) {
      j++
    }
    out.push(...together(sends.slice(i, j).map((r) => [`${r.kind} ${r.name}`])))
    i = j
  }
  return out
}

// A block sent again straight after itself is one pass of a loop.
function passes(sends: Send[]): Send[] {
  const out = [...sends]
  for (let folded = true; folded; ) {
    folded = false
    for (let size = 1; size <= out.length / 2 && !folded; size++) {
      for (let i = 0; i + 2 * size <= out.length; i++) {
        if (spell(out.slice(i, i + size)) === spell(out.slice(i + size, i + 2 * size))) {
          out.splice(i + size, size)
          folded = true
          break
        }
      }
    }
  }
  return out
}

export function build(service: string, runs: Run[]): Doc {
  const inputs = new Map<string, Input>()
  const branches = new Map<string, Map<string, Branch>>()
  const outputs = new Map<string, { fields: Set<string>; answers: Set<string> }>()
  const carriedBy = new Map<Branch, Map<string, Set<string>>>()

  for (const run of [...runs].sort((a, b) => byBytes(`${a.feature}\n${a.scenario}`, `${b.feature}\n${b.scenario}`))) {
    const label = `${run.feature}: ${run.scenario}`
    const records = [...run.records].sort((a, b) => a.seq - b.seq)
    const acting = (r: Traced) => r.step === "Action"
    const sent = new Map<number, Traced[]>()
    const carried = new Map<number, Map<string, Set<string>>>()
    let last = -1
    records.forEach((r, i) => {
      const message = `${r.kind} ${r.name}`
      if (r.dir === "in" && acting(r)) {
        last = i
        sent.set(i, [])
        carried.set(i, new Map())
        if (!inputs.has(message)) {
          inputs.set(message, { message, branches: [] })
          branches.set(message, new Map())
        }
      } else if (r.dir === "out") {
        const output = outputs.get(message) ?? { fields: new Set<string>(), answers: new Set<string>() }
        leafPaths(r.body, output.fields)
        const answer = r.error ?? r.answered
        if (answer) {
          output.answers.add(answer)
        }
        outputs.set(message, output)
        if (last >= 0 && acting(r)) {
          sent.get(last)!.push(r)
          const of = carried.get(last)!
          leafPaths(r.body, of.get(message) ?? of.set(message, new Set()).get(message)!)
        }
      }
    })
    for (const [i, sends] of sent) {
      const message = `${records[i].kind} ${records[i].name}`
      const settledSends = passes(settled(sends))
      const key = spell(settledSends)
      const branch = branches.get(message)!.get(key) ?? { ...(settledSends.length > 0 ? { sends: settledSends } : {}), cases: [] }
      branches.get(message)!.set(key, branch)
      if (!branch.cases.includes(label)) {
        branch.cases.push(label)
      }
      const into = carriedBy.get(branch) ?? carriedBy.set(branch, new Map()).get(branch)!
      for (const [m, fields] of carried.get(i)!) {
        const all = into.get(m) ?? into.set(m, new Set()).get(m)!
        fields.forEach((f) => all.add(f))
      }
    }
  }
  const withSent = (b: Branch): Branch => {
    const sent = [...(carriedBy.get(b) ?? [])].filter(([, fields]) => fields.size > 0).sort(([x], [y]) => byBytes(x, y))
    if (sent.length === 0) {
      return b
    }
    const { sends, cases } = b
    return { ...(sends ? { sends } : {}), sent: Object.fromEntries(sent.map(([m, f]) => [m, [...f].sort(byBytes)])), cases }
  }

  const doc: Doc = { specrig: format, service, inputs: [] }
  for (const message of [...inputs.keys()].sort(byBytes)) {
    const input = inputs.get(message)!
    input.branches.push(...[...branches.get(message)!.values()].map(withSent))
    input.branches.forEach((b) => b.cases.sort(byBytes))
    input.branches.sort((a, b) => byBytes(spell(a.sends ?? []), spell(b.sends ?? [])))
    doc.inputs.push(input)
  }
  const outgoing = [...outputs.keys()].sort(byBytes)
  if (outgoing.length > 0) {
    doc.outputs = outgoing.map((message) => {
      const { fields, answers } = outputs.get(message)!
      return {
        message,
        ...(fields.size > 0 ? { fields: [...fields].sort(byBytes) } : {}),
        ...(answers.size > 0 ? { answers: [...answers].sort(byBytes) } : {}),
      }
    })
  }
  return doc
}

export function encode(doc: Doc): string {
  return header + YAML.stringify(doc, { indent: 2, lineWidth: 0 })
}
