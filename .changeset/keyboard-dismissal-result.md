---
'@e2e-dev/core': patch
---

Stop cached replay when a failed `dismiss_keyboard` may have moved the screen. If the device refused the gesture before sending input, recovery actions remain replayable. The tool also asks the agent to check whether the target is clear.
