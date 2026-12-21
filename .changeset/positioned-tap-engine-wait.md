---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `locator.tap({ position })` and `locator.click({ position })` landing in the wrong spot while an element moves. The runner now sends the element and offset to engines that opt in instead of tapping a fixed point right away.

Engine authors can set `actions.position: true` in `EngineActions` to receive `position` on `tap` and wait for the element to stop moving.
