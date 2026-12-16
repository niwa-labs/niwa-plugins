# @niwa-labs/niwa-gate

Opt-in three-tier shell and file command approval gate plugin for [Niwa](https://github.com/niwa-labs/niwa).

Subscribes to reverse permission requests and cascades through:

1. **Tier 1 (Deterministic Policy)** — zero-dependency POSIX shell parser and path policy with instant allow/deny/escalate decisions.
2. **Tier 2 (Local Decision Engine)** — single-shot gray-zone classification via `@niwa-labs/niwa/decision`.
3. **Tier 3 (Strong Reviewer)** — read-only review session for high-risk or escalated commands, always failing closed to the human owner.

## Install

```sh
bun add @niwa-labs/niwa @niwa-labs/niwa-gate
```

## License

[MIT](LICENSE)
