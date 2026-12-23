# specrig

A Playwright harness for a web app developed specification first: the cases are
written and approved before the code, and the code is changed until they pass.

- **Backends are stood in for by their contract.** Every origin the app talks to is
  named in `harness.config.ts`. A step declares what a backend answers; the answer
  and every request the app sends are checked against the backend's OpenAPI
  document. A request to an origin the config does not name, a call no step
  answered, or anything the contract does not allow fails the test.
- **Every setting the app reads is answered.** Whether the app reads its backend's
  address at runtime (`/config.js`) or at build (`import.meta.env.VITE_*`), the
  harness points it at the stand-in, and a check fails when the app reads a setting
  the config does not answer.
- **Two records in specrig's format.** `tests/surface.yaml` is what the code can
  request, read from the code. `tests/flows.yaml` is what the cases make the app
  send, step by step. `specrig-flows` reads them beside its backends' records as
  one system: one binary for every stack, from
  [specrig-go's releases](https://github.com/specrig/specrig-go#a-projects-flows),
  with no Go needed.
- **Rule #11 for the people and agents who write the cases.** `init` writes
  `specrig.md`, which holds an agent to the order: cases, approval, then code, each
  edit in a mode the human switched on, and one line in the app's `AGENTS.md`
  brings it in; each step's own text is under `specrig/`, read when its mode is on.
  `specrig agents` rewrites them, and `specrig rules` gives the
  specrig plugin for Claude Code the app's rules, so it refuses an edit the mode
  does not allow before it happens.

## Packages

| package | what it is |
|---|---|
| [`@specrig/web`](packages/web) | the core, independent of the build tool: the harness, the contract check, the records, the reporter, the rules of the Rule #11 modes, and the engine behind `init` |
| [`@specrig/vite`](packages/vite) | for an app built with Vite: the `runtimeConfig` plugin, the settings checks, the `webServer` helper, and the `specrig` command |

## Getting started

In the app's directory:

```bash
npx @specrig/vite init --backend api=apiUrl --contract api=../docs/openapi.yaml
```

`--backend` names a backend the app's HTTP client calls and the setting that points
at it: a field of the runtime config, or a variable the build reads. `init` finds
the settings itself — the map handed to `runtimeConfig(...)` in the Vite config,
and every `import.meta.env.*` read under `src/` — and refuses a setting the app
does not read. Every other setting ending in `Url` or `URL` becomes a page the app
sends its users to; the rest become constants the harness answers empty.

| option | |
|---|---|
| `--backend <name>[=<setting>]` | a backend and the setting that points at it; repeatable |
| `--contract <name>=<path>` | its OpenAPI document, from the app's directory |
| `--failure <name>=<schema>` | the schema of a 5xx it may answer on any route |
| `--service <name>` | the app's name in its records; `package.json`'s by default |
| `--server <command>` | the command that starts the app's server, for an app that renders on one; a backend may then name the variables the server reads, comma-separated |

`init` writes no file that exists, save `specrig.md`, those under `specrig/` and
the line an `AGENTS.md` lacks. It writes:

| file | who changes it |
|---|---|
| `harness.config.ts` | whoever owns the platform: a new origin, a new setting |
| `playwright.config.ts`, `tests/internal/` | nobody, as a rule |
| `specrig.yaml`, naming the tool the plugin asks: `guard: [npx, --no, specrig]` | whoever owns the platform: an area, a client's backend |
| `tests/internal/boot.spec.ts` | the answers an empty app needs to boot, if any |
| `tests/steps/bdd.ts` | nobody: it is where steps import `Given`, `When`, `Then` from |
| `tests/feature/` | the cases |
| `AGENTS.md`, and `CLAUDE.md` linked to it; to an `AGENTS.md` there already, the line that brings `specrig.md` in | whoever owns the platform: what the app is for |
| `specrig.md`, and the steps `specrig/spec.md`, `specrig/redgreen.md`, `specrig/audit.md` | nobody: `specrig agents` rewrites them |

and adds `@playwright/test`, `playwright-bdd` and the two specrig packages to
`devDependencies`, a `test` script if there is none, and the test output to
`.gitignore`. A `specrig.yaml` that is there already and names no guard is kept,
and `init` says to add the line.

Then:

```bash
npx --no specrig surface
```

```bash
npx --no specrig agents
```

```bash
npx --no bddgen && npx --no playwright test
```

The first writes `tests/surface.yaml` from the code, the second `specrig.md` and
`specrig/` from `specrig.yaml`, and the third runs the suite, with Playwright's
browsers installed by `npx playwright install`, and writes `tests/flows.yaml`. How
and where they run — a `Makefile`, the `package.json` scripts, CI — is the
project's. The `agents` command fails while `AGENTS.md` does not bring `specrig.md`
in, or still carries Rule #11 from before there was one.

## Writing a case

A case is a scenario in `tests/feature/`:

```gherkin
Feature: The shop

  Scenario: The visitor sees what the shop sells
    Given the shop sells "Tea" and "Coffee"
    When the visitor opens the shop
    Then they see "Tea" and "Coffee"
```

The suite without steps prints the snippets to start from. Steps receive the
`edges` fixture:

```ts
import { expect } from "@playwright/test"
import { Given, Then, When } from "./bdd"

Given("the shop sells {string} and {string}", async ({ edges }, first: string, second: string) => {
  edges.api.reply("GET", "/items", 200, [{ name: first }, { name: second }])
})

When("the visitor opens the shop", async ({ page }) => {
  await page.goto("/")
})

Then("they see {string} and {string}", async ({ page }, first: string, second: string) => {
  await expect(page.getByRole("listitem")).toHaveText([first, second])
})
```

| | |
|---|---|
| `edges.<backend>.reply(method, path, status, body, headers?)` | what the backend answers; a segment in braces, `/orders/{id}`, takes any value, and the exact path wins — in every call here that names a path |
| `edges.<backend>.replyTo(method, path, query, status, body, headers?)` | the same, for a request whose query has these values; the reply naming the most of them wins |
| `edges.<backend>.replyWith(method, path, answer, headers?)` | the answer worked out from each request: `answer` takes what `requests` returns one of and gives `[status, body]`; a reply naming no query, checked as the others |
| `edges.<backend>.hold(method, path, query?)` | the requests the query takes wait until a step releases them; the hold naming the most of the query takes a request |
| `edges.<backend>.release(method, path, query?)` | answers what that hold kept waiting with what the backend answers by then, and what comes after it at once |
| `edges.<backend>.drop(method, path, query?)` | the requests the query takes reach the backend and the connection breaks with no answer, as on a phone in a lift: `requests` has them, the app's `fetch` rejects, and the record says `no answer`; a reply declared for the same query afterwards mends it |
| `edges.<backend>.requests(method, path)` | what reached the backend, with query, body and `from`: `server` for what the app's server sent, `page` for what the page did |
| `edges.<backend>.socket(path, { open?, message? })` | the backend's side of a socket the page opens to it: the frames it says once the socket is open, and the frames it answers each frame with |
| `edges.<backend>.push(path, frame)` | a frame the backend sends to every socket the page has open on the path, once one is |
| `edges.<backend>.frames(path)` | the frames that reached the backend on the path |
| `edges.visited` | the pages the app sent the user to |

A body is answered as JSON, unless the reply's headers name another
`content-type`: then a string goes as it is — a script, a CSV, a page. A frame
is an object, sent as JSON, or a string, sent as it is; a frame that reached the
backend is read as JSON where it parses.

A call no step answered gets a 501 and fails the test, named. After the test, every
request and every answer is checked against the backend's contract: an unknown
route, an undocumented status, or a body of the wrong shape fails it.

Backends may share an origin, as services behind one gateway do. Each then names
the routes it takes — its contract's, and `routes` beside it or in its place:

```ts
backends: {
  apostle: { origin: "https://api.shop.test", contract: "../docs/customer.yaml" },
  catalog: { origin: "https://api.shop.test", routes: ["POST /api/catalog/product", "WS /api/catalog/live"] },
},
```

A request is the backend's whose route takes it, whichever client of the app
sent it. Two backends whose routes could take one request are refused before the
first test, naming both routes: there is no precedence among them, the more
exact included. A request no route takes fails the test, and a step declaring a
reply, a hold or a socket for a route its backend does not take fails at once.
A backend alone on its origin takes everything sent there.

A socket the page opens to a backend's host, `wss://` for `https://`, is that
backend's; one it opens to the app's own origin or a live asset is let through,
and one to any other origin fails the test, as a request would. A socket no step
declared a conversation for fails the test too.

A held request does not keep the harness waiting after a step, and one no step
released fails the test, named, unless the app gave up on it. So a case can see what
the app shows while it waits, give it two answers in the order the case chooses, or
pass its timeout:

```gherkin
  Scenario: The visitor sees the shop loading until it answers
    Given the shop sells "Tea" and "Coffee"
    And the shop is slow to answer
    When the visitor opens the shop
    Then they see the shop loading
    When the shop answers
    Then they see "Tea" and "Coffee" under "Corner shop"
```

The second step holds — `edges.api.hold("GET", "/items")` — and the fifth releases —
`await edges.api.release("GET", "/items")`. A timeout is a hold no step releases,
passed on the test's clock: `page.clock.install()` before the request, then
`page.clock.runFor(...)` past the timeout, which that clock counts when the app does
with `setTimeout` or `AbortSignal.timeout`.

## `harness.config.ts`

```ts
import { defineConfig } from "@specrig/web"

export default defineConfig({
  root: import.meta.dirname,
  service: "shop",
  runtime: { path: "/config.js", global: "__CONFIG__", constants: { mapsKey: "" } },
  build: { constants: { VITE_SHOP_NAME: "Corner shop" } },
  backends: {
    api: { origin: "https://api.shop.test", field: "apiUrl", contract: "../docs/openapi.yaml", failure: "Error" },
  },
  pages: {
    help: { origin: "https://help.shop.test", env: "VITE_HELP_URL" },
  },
  assets: {
    maps: { origin: "https://maps.example.com" },
  },
  surface: { client: "HttpClient" },
})
```

| key | |
|---|---|
| `backends` | origins stood in for; `field` or `env` is the setting that points the app at one, `routes` what one takes of an origin it shares |
| `pages` | origins the app sends its users to; a navigation there is recorded in `edges.visited` and answered with an empty page |
| `assets` | origins the app loads images or scripts from; answered from `files` (`{ "/path": { type, body } }`) where a path has one, the rest empty, or with `live: true` by the origin itself, and the run then needs the network; nothing they are asked is recorded |
| `runtime` | the script the harness serves at `path` as `window.<global>`: the fields that point at stand-ins, and the constants |
| `build` | the constants the build is given, beside the variables that point at stand-ins |
| `surface` | the class through which the app sends its requests; `tsconfig` and `sources` if not `tsconfig.app.json` and `src` |
| `server` | the app's own server, for an app that renders on one: see below |
| `boot` | `(backends) => …`: what the backends answer in every test before its first step — to the page, and to the server as it starts |
| `settle` | `ignore`: the packages whose timers send nothing, which the harness does not wait for between steps: see the records below |

**A third-party script** — a captcha, a payment form, a map — is an origin the
app loads code from, and the harness knows no vendor's code. The app's platform
writes a fake of what the app calls of it, and the origin answers it as an
asset's file, so that every case has it and the flows hold only what the app
sends. What the fake hands the app, a token say, is what a case then finds in
what reached the app's own backend. A vendor whose own requests a case reads —
a payment form's API, say — stays a backend with no contract, its replies
declared in `boot`.

## Settings: at runtime or at build

An app reads its backend's address one of two ways, and `init` sets up whichever it
finds.

**At runtime.** `runtimeConfig` serves the settings as a script in dev and preview,
from `.env`, and leaves `config.js.template` in the build for the image to fill from
its environment at start:

```ts
import { runtimeConfig } from "@specrig/vite"

export default defineConfig({
  plugins: [runtimeConfig({ apiUrl: "API_URL", mapsKey: "MAPS_KEY" })],
})
```

The harness serves its own `/config.js` with the stand-ins' origins. The check
reads the settings from the script the app's server answers with, so it holds for
any server that serves one.

**At build.** The app reads `import.meta.env.VITE_API_URL`. `webServer(harness)` in
`playwright.config.ts` builds the app with the stand-ins' origins in the
environment, which Vite prefers to `.env`. The check reads every
`import.meta.env.*` under `src/`.

## An app that renders on a server

An app that renders its pages on a server of its own — its own Express, Nuxt,
`next start` — asks its backends from there too, where Playwright does not see.
The harness starts that server for every test, and stands in for what it sends
as it does for the page:

```ts
export default defineConfig({
  // …
  backends: {
    api: { origin: "https://api.shop.test", serverEnv: ["API_HOST_FOR_SSR", "API_HOST_FOR_BROWSER"] },
  },
  server: {
    command: "node server/index.js",
    build: "npm run build",
    env: { NODE_ENV: "production" },
  },
})
```

| key | |
|---|---|
| `server.command` | starts the server, from the app's directory, through the shell |
| `server.build` | builds what it serves, before the first test that needs it, when the app changed since the last build |
| `server.env` | the constants the server reads |
| `server.port` | where it listens, when nothing else can say |
| `server.preload` | `false` for a server the preload cannot be loaded into |
| `server.timeout` | how long it may take to listen; 30 s by default |
| `server.scope` | `"worker"` for one server per worker, serving its tests in turn; `"test"` by default |
| `serverEnv` | on a backend or a page: the variables of the server's that point at it |

Every test has a server of its own, stopped after it: a cache the server fills
in one test is not what another reads. A server that keeps nothing between
requests, as one in production serves everyone, can be started once per worker
with `scope: "worker"`. Then what the server sends while serving a request of a
test's page is answered by that test's stand-ins, whatever the server awaits or
arms in between, through the preload, so `preload: false` cannot be used with it.
What it sends for a test that has ended fails the worker, naming the test; what
it sends for no request is answered by the test running, and by the stand-ins of
`boot` between tests. Its clock is set back to the real time after each test.
A server that ends during a test fails that test, and the next is served by a
new one. The page is given the server's address
as `baseURL`, so `playwright.config.ts` has no `webServer`, and imports
`harness.config.ts` so that its workers build once between them; `init --server`
writes it so.

A run builds only when the app changed since the last build: the build command,
the variables the harness config gives it, and every file git sees under the
app's directory, `tests/` aside and what `.gitignore` names aside. A run that
changed only its steps, cases or records serves the last build. An app outside
git builds every run. What the key does not see — an installed package that
changed without its lockfile, a variable of the shell's the build reads, a build
output deleted by hand — calls for `SPECRIG_REBUILD=1`. The one record of the last
build is `specrig/<hash of the app's path>/last.json` in the system's temporary
folder.

**What the server sends.** The harness starts the server with a module of
`@specrig/web` loaded into it — through `NODE_OPTIONS` for Node, `BUN_OPTIONS`
for Bun. It sends what the server's `fetch`, `http.request` and `https.request`
ask of any origin but its own to the harness, which answers it from the stand-in
of that origin, with the same replies, holds and contract checks as the page's;
a request to an origin the config does not name fails the test. A server the
module cannot be loaded into is given the harness as its `HTTP_PROXY` and
`HTTPS_PROXY`, and Node's own clients take it with `NODE_USE_ENV_PROXY`: that
reaches a stand-in with an `http://` origin, and needs `server.port`, or a server
that listens on `PORT`.

**Where it listens** is what the module hears the server's first `listen` say,
whatever port it chose; a `PORT` is set all the same, free, for a server that
reads one.

**The clock.** What a step does to `page.clock` is done to the server's clock
too: `Date`, the timers, `performance.now` and `AbortSignal.timeout` in its
process run on the test's time, paused, run for or fixed as the page's are. A
timer armed before the first call keeps the native clock it was given.

**A server that ends** during a test fails it, with what it printed; whatever
the server printed is attached to a test that fails.

## The records

Both are specrig's format and say so first — `specrig: surface/1`,
`specrig: flows/2` — so that `specrig-flows` finds the app by them and reads them
beside its backends' records. Each is rewritten by
what has its source, and nothing compares it on the way: a project that rewrites
them in CI and then runs `git diff --exit-code` sees a record that fell behind as
a diff. [What else is worth running there](https://github.com/specrig/specrig-go#in-ci)
is the same for every stack.

**`tests/surface.yaml`** lists the requests the code can send, by the client that
sends them; `specrig surface` writes it. It is read from the
code through the TypeScript compiler, for a TypeScript app or a JavaScript one
with a `jsconfig.json`: every call to the client's `get`, `post`, `put`, `patch`
or `delete`, its path followed through constants, templates and the callers of
the function that builds it. A segment that varies is written `{}`. What a record
cannot learn from the code — the backend a client calls, when the project cannot
tell — goes into `specrig.yaml` beside it:

```yaml
flows:
  clients:
    lib/http-client.httpClient: apostle
```

**`tests/flows.yaml`** lists what the cases make the app send. Every `When` step,
as written, is an input, and what reached a backend after it — until the next
`When` or `Given` — is what it sent, named by the route of the backend's contract
that takes it, or as sent for a backend with no contract. Before the next step the
harness waits for what the page has yet to send: the requests in flight, every
timer of up to a second the page arms within a second of the step — a debounce, a
retry, through the test's clock too — and the work the page has queued, such as a
render; then 50 ms with nothing more. Every whole run rewrites it, a failing one
included; a run narrowed to some cases writes nothing.

A library's own timers — a ripple, a lazy-loaded image, a size poll — send nothing,
yet the harness waits them out after every step. `settle: { ignore: ["vuetify",
"vue-lazyload"] }` names the packages it does not wait for: a timer counts as a
package's when the code that arms it maps, through the source map of the app's own
script, into `node_modules/<package>`. So the build the harness runs keeps its
source maps (`vite build --sourcemap`); a script without one, or a place it does
not map, is waited for as before. A package named here that does put off a request
loses that request from the records: comparing `tests/flows.yaml` before and after
naming one shows it.

## Modes and rules

The `specrig.md` that `init` writes holds the people and agents who write the cases
to three steps, with a stop after each: the cases, then approval by a human, then
the code, changed until every case that was red for its own reason is green. Every
edit is made in a mode only the human switches — spec, redgreen or platform, and
redgreen until one is switched — and an edit the mode does not allow is a stop. Auto mode, which the human
switches on too and nothing offers, runs the whole cycle without a stop for a
human who reviews it all at once; it takes the areas and grants of spec and
redgreen, and keeps the platform's files closed.

`specrig rules` prints, for the app it runs in, the modes, the classes its layout
fills and its areas, as one line of JSON —
[rules/1](https://github.com/specrig/protocol/blob/main/guard.md#rules1), what the
plugin checks every edit against:

```bash
npx --no specrig rules
```

It switches nothing: which mode is on, and what was granted, is the plugin's to
hold. A path takes the first class that names it:

| class | paths | open in |
|---|---|---|
| the humans' | `CONTRIBUTING.md` | no mode |
| generated | `specrig.md`, `specrig/`, `tests/rules.md`, `tests/surface.yaml`, `tests/flows.yaml` | no mode |
| platform | `harness.config.ts`, `tests/internal/`, `playwright.config.ts`, `specrig.yaml`, `AGENTS.md`, `CLAUDE.md` | platform |
| cases | `tests/cells/`, `tests/feature/**/*.feature` | spec, auto |
| tests | the rest of `tests/` | redgreen, auto |
| production | everything else | redgreen, platform, auto |

An area is a named set of paths. One with its own modes takes its paths out of
the class table; one without follows it, and its grant only adds:

| area | paths | open in | granted in |
|---|---|---|---|
| deps | `package.json` and the lockfile: `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` with `pnpm-workspace.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb` | platform | redgreen |
| steps | `tests/steps/` | as the table says | platform |

`specrig.yaml` replaces a default by naming it, and adds its own — a monorepo's
shared contracts, say. An area naming a mode the table does not have is an error
that names the area.

```yaml
guard: [npx, --no, specrig]
agents:
  areas:
    contracts:
      paths: [../docs/api/]
      modes: [spec, platform]
```

A path is checked where it is written and where it leads through a symlink, and
refused if either is; each name is compared as its directory spells it, so on a
case-insensitive filesystem `Specrig.yaml` is `specrig.yaml`.

**The specrig plugin for Claude Code enforces the modes.** The human switches with
`/specrig:<mode>` and grants with `/specrig:allow <area>`; the plugin reads the
rules of the tool `specrig.yaml` names once a session, and refuses an edit the mode
does not allow before it happens:

```
/plugin marketplace add specrig/specrig
/plugin install specrig@specrig
```

Without it, the agent reads the same tables in `specrig.md` and holds the boundary
itself.

### The model of a feature

Before the cases, spec mode writes the model of the feature to `tests/cells/`,
one file a feature, committed with the cases: the rules it keeps, what it touches, and
an answer to each of its cells — a case, another cell, a fact, out of scope, or a
question for the owner. `specrig-cells`, released with
[specrig-go](https://github.com/specrig/specrig-go/releases) for macOS, Linux and
Windows with `checksums.txt`, adds the cells of what the feature touches: of each page,
opened by its link or with the session over, and of each request, still on its way,
pressed again before the answer or answered after a later one. It fails while a cell has
no answer, a case it names does not exist, an `as` names nothing, an `out` does not say
whose it is, no page or no rule is written or a question is open; with no file named it
checks every model of the app, as the protocol's
[cells.md](https://github.com/specrig/protocol/blob/main/cells.md) says:

```bash
curl -fsSLO https://github.com/specrig/specrig-go/releases/latest/download/specrig-cells-linux-amd64
```

```bash
curl -fsSLO https://github.com/specrig/specrig-go/releases/latest/download/checksums.txt
```

```bash
shasum -a 256 --check --ignore-missing checksums.txt
```

Made executable and put on the `PATH` as `specrig-cells`, it runs from the app's
directory:

```bash
specrig-cells .
```

Where the neighbours are in the same repository, `specrig-cells --system <root> .`
also asks about each refusal their cases and the app's disagree on.

```bash
specrig-cells --breaks --since main --first "npx playwright test -x refunds.feature" \
  . -- npx playwright test -x
```

asks what the cases check: it makes each condition the branch changed always true and always
false and names those no case noticed. Each break runs on the feature's own cases, the command
of `--first`, and on the whole suite only where they stay green; one a case noticed is not run
again while the function around it and the tests' lines stand. Without `--since` it
breaks the code the models name. The files stay as they are and the app is not copied:
the build is given the broken text as it loads the file, by Vite, Rollup or Rolldown, and so
is a server Node runs from its own modules, on Node 22.15 or later. A build by anything else,
as Next's, and a server on Bun are named as not tried.
`specrig-cells --swap <file>=<other> . -- npx playwright test` runs the suite once on a break of your
own.

```bash
specrig-cells --bare . -- npx playwright test
```

asks what the page does without a field its backend need not send. It runs the suite as it is
and then a few times more with one field gone from the answers of each case: one the
contract does not require left out, one it lets be null made so. It names the field where the
page throws, shows `undefined` or `NaN`, or asks for `/orders/undefined`, and not where a case
only misses the value it asserts. A backend with no `contract` in `harness.config.ts` is left
out, and so are its sockets.

```bash
specrig-cells --rules tests/rules.md .
```

writes one page from the models and the cases: the rules of every feature, what the
owner decided, the open questions, and the answers to one kind of cell side by side.
It is what a reviewer reads first, as a diff, and no mode opens it.

## The protocol

What every specrig stack agrees on — the records, the rules, the modes and the
text of `specrig.md` and `specrig/` — is [specrig's protocol](https://github.com/specrig/protocol).
`packages/web/protocol` holds a pinned copy of its data: `modes.yaml` and
`agents/*.md`, which the published `@specrig/web` carries and `rules`, `init` and
`specrig agents` read, and the fixtures, which the tests run. Every agents fixture
goes through the check of `AGENTS.md`; a record fixture goes through the flows
writer, unless it holds what a web app never sends its writer — inputs other than
`When` steps, outputs other than HTTP, refusals, threads — and the test says which.
The guard fixtures are the plugin's to run. This repository implements `surface/1`,
`flows/2`, `rules/1`, `modes/1` and `agents/1`.

## Limits

- Vite is the only build tool with an adapter.
- Requests are read from one client class; an app that calls `fetch` or a library
  directly has no `tests/surface.yaml` to speak of.
- An app's server is stood in for on Node and Bun. A runtime the preload is not
  loaded into — Deno, a server not written in JavaScript — is reached only as far
  as its clients read `HTTP_PROXY`, and keeps its own clock. Workers' `workerd`
  takes neither.
- A server's request to a loopback address is to the app itself, and is not
  stood in for; nor is one sent past `http`, `https`, `fetch` and the proxy, as
  `undici.request` with a dispatcher of its own.
- Service workers are blocked, since what one fetches for the page passes no
  stand-in: a page's offline behaviour is not specified here.
- Sockets are stood in for on the page. One the app's server opens through
  `http` fails the test; one it opens through Node's own `WebSocket` is not seen.
- Frames are not written to `tests/flows.yaml`: flows/2 has no kind for them.

## From a checkout

To try a change to specrig in an app before it is released, the app installs the
packages from a checkout of this repository, built with
`npm install && npm run build`, and unsaved, so that `package.json` stays
installable without it:

```bash
npm install --no-save --install-links ../specrig-js/packages/web ../specrig-js/packages/vite
```

`init` run from a checkout adds neither package to `package.json`, and prints this
command, with the checkout's paths, to run before every run:

```bash
node ../specrig-js/packages/vite/dist/cli.js init --backend api=apiUrl
```

## Development

```bash
make test
```

builds both packages and runs their tests, then the suite of the app in
`packages/vite/test/app`, which reads its backend's address at build; Playwright's
browsers have to be installed. `make test-docker` does the same in Playwright's
image.

```bash
make protocol
```

refreshes `packages/web/protocol` from a checkout of the protocol at
`PROTOCOL`, `../protocol` by default.

### Releasing

Both packages carry one version, and a tag `v<version>` releases them: the
`publish` workflow checks that the tag names the version of both, runs the tests,
and stages both packages through npm's trusted publishing, with no token. A
maintainer then approves each with 2FA, on npmjs.com or from the CLI.

```bash
npm version 0.1.1 --workspaces --no-git-tag-version
git commit -am "chore: release 0.1.1"
git tag v0.1.1
git push origin main v0.1.1
```

```bash
npm stage list @specrig/web
npm stage approve <stage-id>
```

A caret range below 1.0 stops at the minor version, so when the minor changes,
`@specrig/vite`'s range for `@specrig/web` changes with it.

## License

[MIT](LICENSE)
