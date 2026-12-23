---
'@e2e-dev/web': minor
---

**Breaking:** Remove Playwright (`playwright-core`) from `@e2e-dev/web` and run Chromium, Firefox, and WebKit directly over CDP.

- Chromium downloads a pinned Chrome for Testing build. Firefox and WebKit download pinned standalone `e2e-browser` CDP builds from `downloads.e2e.com`, verified with SHA-256. Both run headless on macOS arm64 and Linux x64; other hosts, `--headed`, and `touchscreen: true` fail with `UNSUPPORTED_CAPABILITY`.
- On Linux, Firefox requires glibc 2.39 or newer (Ubuntu 24.04+), and WebKit requires a non-root user and unprivileged user namespaces.
- On macOS and Linux, Firefox and WebKit fail with `UNSUPPORTED_CAPABILITY` for `file:` app URLs. WebKit also fails with `UNSUPPORTED_CAPABILITY` when you set `timezoneId`.
- `web({ browser: 'firefox', webMcp: true })` now fails with `INVALID_CONFIG` (`webMcp` is Chromium-only), and Firefox `app.permissions` no longer accepts `local-network-access`, `push`, or `screen-wake-lock`.
- `surfaceOf(context)` now returns a `CdpLiveSurface` instead of `PlaywrightLiveSurface`. `page()` and `browser()` return a `CdpSession`, and `contextId()` and `targetId()` return the context and target IDs.
- The browser cache moves from `PLAYWRIGHT_BROWSERS_PATH` and `ms-playwright` to `E2E_BROWSERS_PATH`. The defaults are `~/.cache/e2e/browsers` on Linux, `~/Library/Caches/e2e/browsers` on macOS, and `%LOCALAPPDATA%\e2e\browsers` on Windows.

#### Migration

Use `screen` and `context` methods or send CDP commands through `surfaceOf`.

```diff
- const page = surfaceOf(context)!.page();
- const title = await page.title();
+ const session = surfaceOf(context)!.page();
+ const { result } = await session.send<{ result: { value: string } }>('Runtime.evaluate', {
+   expression: 'document.title',
+ });
```

Update the browser cache path in CI.

```diff
- path: ~/.cache/ms-playwright
- key: playwright-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('package-lock.json') }}
+ path: ~/.cache/e2e/browsers
+ key: e2e-browsers-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('package-lock.json') }}
```

If you set `PLAYWRIGHT_BROWSERS_PATH`, set `E2E_BROWSERS_PATH` instead.

Replace `PLAYWRIGHT_DOWNLOAD_HOST` with `E2E_DOWNLOAD_HOST` for browser mirrors. Set `NODE_USE_ENV_PROXY=1` alongside `HTTPS_PROXY` for browser downloads through a proxy.

Serve local apps over HTTP or HTTPS for Firefox and WebKit, and remove `timezoneId` from WebKit targets.

See [Installing browsers](https://e2e.com/docs/reference/web#installing-browsers) and [surfaceOf](https://e2e.com/docs/reference/web#surfaceof).
