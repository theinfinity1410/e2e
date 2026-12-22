# @e2e-dev/web

The browser engine for [`e2e`](https://www.npmjs.com/package/e2e) drives
Chromium, Firefox, and WebKit directly over the Chrome DevTools Protocol
(CDP) without Playwright.

## Install

```bash
npm install --save-dev e2e @e2e-dev/web
```

To drive a browser from a program without the test runner, install
[`@e2e-dev/core`](https://www.npmjs.com/package/@e2e-dev/core) instead of `e2e`, and
import `web` from `@e2e-dev/web/engine`:

```bash
npm install @e2e-dev/core @e2e-dev/web
```

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

export default {
  targets: [{ name: 'web', engine: web({ app: { url: 'http://localhost:3000' } }) }],
} satisfies E2EConfig;
```

`web({ app })` takes the app under test: `url` (the base URL
`screen.navigate()` resolves against) or `service` (the name of a config
service, such as a `server()` from `e2e`, whose yielded `url` it opens), one
of the two required; `basicAuth` (`{ username, password }` sent to that
origin and redacted from output); and `permissions`. The target takes
`environment` (`test`, `staging`, `production`; default `test`), `appIdentity`
(names the app, so recordings and sessions survive a changing origin), and `needs`
(other services a run on it starts). Browser options:
`browser` (`chromium` by default, `firefox`, `webkit`, or a `BrowserProvider` that
leases hosted CDP browsers), `viewport`
(`{ width, height }`; default 1280x720), `testIdAttribute` (the attribute
`getByTestId` and a node's `testId` read; default `data-testid`), `userAgent`
(the `User-Agent` every attempt sends and `navigator.userAgent` reports),
`locale` and `timezoneId` (the language and time zone every attempt runs in,
such as `de-DE` and `Europe/Berlin`), `colorScheme` and `reducedMotion` (the
`prefers-color-scheme` and `prefers-reduced-motion` every page reports, from
first paint; `context.emulateMedia` changes them in a test), `initScripts` (scripts every document
runs before the page's own), `webMcp` (`true` enables WebMCP for
`screen.webMcp` on Chromium), and `connect` (attaches to a remote CDP browser).

Local contexts share one browser process by default. Set
`web({ dedicatedProcess: true })` to give each context its own process, or
pass `launch({ name: 'alice', overrides: { dedicatedProcess: true } })`
to the test's `launch` fixture for one context. Closing that context closes
its browser. The option requires a local browser.

### Attaching to a remote browser (`connect`)

Set `connect.cdpEndpoint` to attach to a remote browser over CDP. The engine
calls the async resolver at worker startup and whenever an attempt starts
with a dropped session. The resolver's `AbortSignal` fires if startup or the
attempt is cancelled or times out. Disposing the engine detaches the session.
The remote host owns the browser process.

```ts
engine: web({
  connect: { cdpEndpoint: async () => acquireCloudBrowserSession() },
});
```

For transport recovery, add `connect.reconnectEndpoint(signal)`. This opts
into the remote browser's persistent default context. `cdpEndpoint` then
provisions a fresh, dedicated browser for every attempt, including retries;
`reconnectEndpoint` must return that same browser after a disconnect. The
engine verifies the default context ID and active page target ID, clears stale
references, and never repeats a dispatched operation. A missing target fails
the attempt. The host owns deleting the remote browser after cleanup.

This mode does not support `app.headers`, `app.basicAuth`, `userAgent`, `locale`, `timezoneId`, `deviceScaleFactor`, context reset, or session
state capture and restore. Recording resumes after reconnect, but a segment
lost during the disconnect remains unavailable. See the
[web engine reference](../../docs/reference/web.mdx#recovering-a-cdp-transport)
for the lifecycle and ownership contract.

### Leasing hosted browsers (`browser`)

`connect` has no lifecycle: nothing tells the host when to delete the browser
it provisioned. Pass a `BrowserProvider` as `browser` instead and the engine
asks for a browser when one is needed and gives it back when its scope ends,
on every exit path. `scope: 'worker'` (the default) leases one browser per
worker slot before the workers start and releases them after the last one
ends; a worker whose browser drops leases a replacement itself.
`scope: 'attempt'` leases a fresh browser for each attempt and releases it
when the attempt ends, reattaching through the lease's `reconnectEndpoint`
after a transport drop, with the limits of `connect.reconnectEndpoint`.
Configure either a provider or `connect`. See
[Hosted browsers](../../docs/reference/web.mdx#hosted-browsers) for the contract
and an example against a generic session API.

```ts
engine: web({
  browser: {
    name: 'hosted-browsers',
    acquire: async (request) => ({ id: session.id, cdpEndpoint: session.cdpUrl }),
    release: async (lease) => stopSession(lease.id),
  },
});
```

## Browser members on `context`

The engine adds browser members to `context`, flat: routes, cookies, dialogs,
downloads, the page clock (`context.clock`), plus
`expect(screen).toHaveURL()`, `expect(screen).toHaveTitle()`, and
`expect(locator).toHaveClass()`.
Navigation (`navigate`, `reload`, `back`, `forward`), the keyboard and mouse,
CSS and XPath selectors, and frames are on the screen: `screen.keyboard`,
`screen.mouse`, `screen.locator()`, and `screen.frameLocator()`. Import `test` from this package to have it typed; it is
the same runtime `test` as `e2e`'s. `context.metadata` names the browser and
its version. `screen.navigate(url)` waits for `DOMContentLoaded`. Pass
`{ waitUntil: 'load' }` or `{ waitUntil: 'networkidle' }` to wait longer.

```ts
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('signs in', async ({ screen, context }) => {
  await screen.navigate('/login');
  await screen.getByLabel('Email').fill('user@example.test');
  await expect(screen).toHaveURL('/dashboard');
});
```

### Direct CDP access

Import `surfaceOf` from `@e2e-dev/web` or `@e2e-dev/web/engine` and call
`surfaceOf(context)` to get a `CdpLiveSurface` on Chromium, Firefox, or
WebKit. Call `page()` after navigation for the current tab's session,
`browser()` for browser-wide commands, and `contextId()` and `targetId()`
for the current context and tab IDs. All accessors throw after the context
closes, and direct CDP calls bypass runner recording.

## Install browsers

When the configured browser is missing, the runner downloads its pinned
build before starting the app or the test clock.

- Chromium comes from Chrome for Testing and runs headless or headed on
  macOS (arm64, x64), Linux (x64, arm64), and Windows (x64, arm64, ia32).
- Firefox and WebKit use standalone `e2e-browser` builds from
  `downloads.e2e.com`, verified with SHA-256. Both run headless on macOS
  arm64 and Linux x64; other hosts, `--headed`, and `touchscreen: true` fail
  with `UNSUPPORTED_CAPABILITY`.

In CI, install the browsers in a separate step so you can cache them.

```bash
npx @e2e-dev/web install chromium --with-deps
```

With pnpm, run `pnpm exec e2e-web install chromium --with-deps`.

```text
e2e-web install [chromium|firefox|webkit ...] [--with-deps] [--only-shell]
```

Pass one or more browser names, or omit them to install Chromium. For
Chromium, `--only-shell` downloads only the headless shell. On Linux,
`--with-deps` also installs system libraries. Set `E2E_BROWSERS_PATH` to
use a custom cache directory for installs and runs.

## Documentation

Full documentation lives at [e2e.com/docs](https://e2e.com/docs).
