import { spawnSync } from "node:child_process"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import module from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

// Rolldown reads the files itself, so the text reaches it, and Rollup as well, through a plugin.
const bundlers: [RegExp, string][] = [
  [/\/rolldown\/dist\/index\.mjs$/, "rolldown"],
  [/\/rollup\/dist\/es\/rollup\.js$/, "rollup"],
]
const plain = "?specrig-plain"

function real(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

function install(at: string): void {
  if (!module.registerHooks) {
    throw new Error("SPECRIG_BREAK needs Node 22.15 or later")
  }
  const { Replace } = JSON.parse(readFileSync(path.join(at, "overlay.json"), "utf8")) as { Replace: Record<string, string> }
  const replace = new Map(Object.entries(Replace).map(([file, text]) => [real(file), text]))
  const take = () => writeFileSync(path.join(at, "taken"), "")
  if (replace.size === 0) {
    take()
    return
  }
  const textOf = (file: string): string | undefined => {
    const text = replace.get(real(file))
    return text === undefined ? undefined : readFileSync(text, "utf8")
  }
  const parses = (text: string, format: string): boolean => {
    const file = path.join(at, format.startsWith("commonjs") ? "check.cjs" : "check.mjs")
    try {
      writeFileSync(file, format.endsWith("typescript") ? module.stripTypeScriptTypes(text) : text)
    } catch {
      return false
    }
    return spawnSync(process.execPath, ["--check", file], { env: { ...process.env, NODE_OPTIONS: "" } }).status === 0
  }

  // Each build has a plugin of its own: what one loaded says nothing of another.
  const swap = () => {
    let loaded = false
    return {
      name: "specrig:break",
      load(id: string) {
        const text = id.startsWith("\0") || id.includes("?") ? undefined : textOf(id)
        loaded ||= text !== undefined
        return text ?? null
      },
      renderStart() {
        if (loaded) {
          take()
        }
      },
    }
  }
  Object.assign(globalThis, { [Symbol.for("specrig.break")]: swap })

  module.registerHooks({
    load(url, context, next) {
      if (!url.startsWith("file:") || url.includes("?")) {
        return next(url, context)
      }
      const bundler = bundlers.find(([entry]) => entry.test(url))?.[1]
      if (bundler) {
        const source = [
          `import * as plain from ${JSON.stringify(url + plain)}`,
          `export * from ${JSON.stringify(url + plain)}`,
          `export const ${bundler} = (options) => plain.${bundler}({ ...options, plugins: [globalThis[Symbol.for("specrig.break")](), options.plugins] })`,
        ].join("\n")
        return { format: "module", source, shortCircuit: true }
      }
      const loaded = next(url, context)
      const text = textOf(fileURLToPath(url))
      if (text === undefined) {
        return loaded
      }
      if (parses(text, loaded.format ?? "module")) {
        take()
      }
      return { ...loaded, source: text }
    },
  })
}

if (process.env.SPECRIG_BREAK) {
  install(process.env.SPECRIG_BREAK)
}
