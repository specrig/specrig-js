import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// "What a suite does under a break", in the protocol's cells.md.
export const broken = (): string | undefined => process.env.SPECRIG_BREAK || undefined

const here = path.dirname(fileURLToPath(import.meta.url))
const hook = [path.join(here, "broken.js"), path.join(here, "..", "dist", "broken.js")].find((file) => existsSync(file))

// For every process that builds or serves the app: npm, tsc and the bundler alike.
export function brokenEnv(options = process.env.NODE_OPTIONS): Record<string, string> {
  if (!broken()) {
    return {}
  }
  if (!hook) {
    throw new Error("@specrig/web is not built: there is nothing to give the app a broken file with")
  }
  return { NODE_OPTIONS: [options, `--import=${pathToFileURL(hook).href}`].filter(Boolean).join(" ") }
}
