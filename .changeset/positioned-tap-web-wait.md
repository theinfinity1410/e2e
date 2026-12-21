---
'@e2e-dev/web': patch
---

Fix `locator.tap({ position })` and `locator.click({ position })` tapping before an element stops moving. Across all browsers, positioned mouse taps wait for the element to stop moving inside its own frame and follow a moving frame, while positioned touch taps on Chromium also wait for every containing frame to stop moving. Neither taps through a hidden element or hidden frame, and both fail with `ACTION_FAILED` if the element keeps moving until the timeout.

Also fix plain `tap()` and `click()` retries on Chromium scrolling by the right amount inside scaled scroll containers like `transform: scale(1.5)`.
