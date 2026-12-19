---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Replace JSON recordings for `agent.act()` with editable YAML files that verify the outcome using checks returned by the agent. Each file shows the redacted instruction in `prompt` for review. A passing test can save a verified step without a separate assertion.

Replay finds controls by stable test IDs and checks the control label, input placeholder, row and page before acting. To allow a changing count like `Checkout (3)`, replace `actionLabel` with `actionLabelPattern: Checkout ({integer})` in the recording.

Changing an earlier `agent.act()` prompt or parameter invalidates later recordings in the attempt. Replay waits for the result using the project's `assertionTimeout`.

The built-in `agent.assert()` judge can save exact text and checked state checks. On an unchanged screen, e2e reruns those checks without a model call. A miss still calls the judge, including under `--strict-cache`.

#### Migration

Run the tests once with a model and commit the new recordings before enabling strict replay again. Custom executors can return `verify` on a passing verdict to record a step.

```diff
- pnpm exec e2e run --strict-cache
+ pnpm exec e2e run
```

See [replay recordings](https://e2e.com/docs/cache).
