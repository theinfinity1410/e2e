---
'@e2e-dev/web': minor
---

**Breaking:** Drive Chromium directly over CDP in `web()`.

- Unnarrowed Chromium locator queries collecting more than 50,000 candidate elements fail without retrying as `ENGINE_FAILURE`.
