# Session retry

Install `retryPlugin()` from `@niwa-labs/niwa-retry` alongside the sessions and timers plugins. In a workflow, import the typed effect from `@niwa-labs/niwa-retry/flow`.

```ts
import { retry } from "@niwa-labs/niwa-retry/flow";

const turn = await conversation.send("Finish the review", {
  effects: [retry({ maxAttempts: 3 })],
});
const answer = await turn.wait();
```

Set the same `effects` on `session({ ... })` to apply the policy by default to its tracked sends. A tracked send with `effects: []` opts out of the session default. The first prompt to `session.start` can use the same effect. For workflow questions with retry, use a tracked `send` and `turn.wait()`. Passing effects to `ask(options, prompt)` is rejected.

The attempt limit includes the original turn. A retryable provider rate limit schedules a durable wake, using the provider's delay in milliseconds when available and exponential backoff otherwise. After the wake, the plugin sends `Продолжай` in a new physical turn in the same conversation. The original handle yields the final answer or failure, including through a restart while waiting for the wake. Find the pending `session-retry` sleep on Cockpit's timers page.

An interrupt the harness confirms ends the logical turn: the original handle answers `interrupted`, nothing is retried, and a turn asked for afterwards is an ordinary one. This holds when the interrupt is confirmed before niwa has the receipt of the send, and across a restart of the host once that receipt names the turn.
