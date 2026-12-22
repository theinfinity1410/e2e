---
'@e2e-dev/web': minor
---

**Breaking:** Move tab navigation from `context` to `screen`. Open the first tab with `app.open()` or `screen.navigate(url)`. On web, read `app.baseUrl` from `WebApp`.

`app.open()` activates an open first tab without changing its URL. Use `screen.navigate('/')` to go home. `app.open({ restart: true })` replaces all tabs in the same browser context. `app.close()` closes every tab and keeps the browser context. Replace `app.open(path)`, `context.goto(path)`, and `screen.goto(path)` with `screen.navigate(path)`. Move `keyboard`, `mouse`, `url()`, `title()`, `evaluate()`, `waitForURL()`, `reload()`, `back()`, and `forward()` from `context` to `screen`. Check the tab with `expect(screen).toHaveURL()` and `expect(screen).toHaveTitle()`. Check a class with `expect(locator).toHaveClass(expected)`.

For browser assertions, let `expect(screen)` infer its return type. The web engine no longer exports `BrowserExpectation`.

#### Migration

```diff
- test('lists drafts', async ({ context }) => {
-   await context.goto('/drafts');
+ test('lists drafts', async ({ screen }) => {
+   await screen.navigate('/drafts');
  });
```

- `screen.navigate(url, { timeout })` and the initial `app.open()` wait for `DOMContentLoaded`. Use locator assertions for readiness. On web, use `screen.navigate(url, { waitUntil: 'load' })` to keep the default wait of the removed `browser.goto()`. Web also supports `'networkidle'`.
- Open the app before calling `context.newScreen(url?)`. Call `navigate()` and `back()` on the tab you want. The `screen` fixture stays on the first tab.
- Replace `surfaceOf(engine)` with `surfaceOf(context)` to access that client's live CDP surface. Passing a `web()` engine now throws `INVALID_CONFIG`. Custom executors no longer have direct page access through the engine. Use `ctx.actions` inside an executor.
- Enable `web({ webMcp: true })` and use `screen.webMcp.listTools()` and `screen.webMcp.callTool()` on the tab that owns the tools.
- `FrameScreen` now extends `ScreenQueries`. Use the parent screen for navigation and input. For a screenshot inside a frame, pass a locator to `expect()`. Pass only a selector to `frame.locator()`.
- Use `path` in place of the removed `absolutePath` on web downloads from `waitForDownload()` and `waitForDownloads()`.
- On web, pass `overrides` to `launch(engine, { overrides })` or the test fixture `launch({ name, overrides })`. `WebLaunchOptions` accepts `viewport`, `locale`, `timezoneId` and local `dedicatedProcess`. Use `prepare(web({ app: { url } }))` to share a browser across launches.

`screen.title()` reads only the selected tab. If the renderer does not answer before the action timeout, the read fails with `ACTION_FAILED`.
