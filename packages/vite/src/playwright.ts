import { createRequire } from "node:module"
import path from "node:path"
import { broken, brokenEnv, buildEnv, checks as harnessChecks, type Config, coverage, resolve } from "@specrig/web"
import { expect, test } from "@playwright/test"
import { envRead } from "./env.js"

export function envTest(config: Config): void {
  test("the harness config answers every variable the build reads", () => {
    const read = envRead(resolve(config, config.surface.sources ?? "src"))
    expect(
      coverage(Object.keys(buildEnv(config)), read),
      "variables with no stand-in or constant, and names the app does not read",
    ).toEqual({ missing: [], unknown: [] })
  })
}

export function checks(config: Config): void {
  harnessChecks(config)
  envTest(config)
}

const port = 4173

// Vite gives a variable already in the environment precedence over .env, so the stand-ins win.
export function webServer(config: Config) {
  const vite = createRequire(resolve(config, "package.json")).resolve("vite/package.json")
  return {
    // Not through npx, which passes the signal on a second time and cuts the preview's cleaning up short.
    command: `npm run build && "${process.execPath}" "${path.join(path.dirname(vite), "bin", "vite.js")}" preview --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    env: { ...brokenEnv(), ...buildEnv(config) },
    reuseExistingServer: !broken(),
    timeout: 180_000,
    // Killed, it leaves its lock, and in a container with no init the next run takes that for a live server.
    gracefulShutdown: { signal: "SIGTERM" as const, timeout: 5_000 },
  }
}
