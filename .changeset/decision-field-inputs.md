---
'@e2e-dev/decision': patch
---

Let `decisionExecutor()` use fresh `agent.act` inputs by reference so the runner can replay field fills with each run's value.
