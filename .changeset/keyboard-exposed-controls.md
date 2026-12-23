---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
---

Guide the built-in agent and Decision to tap the visible part of a control when the keyboard blocks a tap by id and dismissal or scrolling cannot uncover it. Decision locates points on the current screenshot while the keyboard is visible and looks up a target again after a failed point action.

If a keyboard dismissal fails after it may have sent input, Decision waits for the keyboard to close and reopen before offering another dismissal in that step.
