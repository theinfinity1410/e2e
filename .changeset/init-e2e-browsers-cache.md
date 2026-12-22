---
'e2e': patch
---

Update `e2e init --ci` workflow templates to cache `E2E_BROWSERS_PATH` (`~/.cache/e2e/browsers` on GitHub Actions, `.cache/e2e/browsers/` on GitLab CI) instead of Playwright's `ms-playwright` cache.
