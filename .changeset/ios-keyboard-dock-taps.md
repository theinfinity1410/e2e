---
'@e2e-dev/mobile': patch
---

Fix `locator.tap()` and `screen.tapAt()` reporting success when a tap hits the iOS keyboard or its Globe and Dictate buttons. This includes focus taps during `fill()` and `clear()`. Covered taps now fail with `ACTION_FAILED` and suggest dismissing the keyboard or scrolling. If a capture cannot rule out keyboard coverage, the engine rechecks node taps. For coordinate taps and `locator.tap({ position })`, check the target again before retrying.

On iOS, `screen.keyboard.dismiss()` now reports an error if the keyboard keeps moving or an incomplete screen capture leaves keyboard visibility unknown. If this happens after a gesture during cached replay, the agent gets a warning to check the screen before trying again.
