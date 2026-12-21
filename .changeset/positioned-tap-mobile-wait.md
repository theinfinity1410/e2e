---
'@e2e-dev/mobile': patch
---

Fix `locator.tap({ position })` and `locator.click({ position })` skipping the `transition` wait after the previous action. Positioned taps now wait for controls that appeared or moved after the last action, refuse controls that become hidden, and fail with `ACTION_FAILED` if the wait runs out of time.
