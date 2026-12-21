---
'@e2e-dev/electron': patch
---

Fix `locator.tap({ position })` and `locator.click({ position })` tapping before an element stops moving. Both touch and mouse positioned taps now wait for movement to stop and fail with `ACTION_FAILED` if the element keeps moving until the timeout, while plain mouse clicks still do not wait.
