# @niwa-labs/niwa-cass

Optional cross-session history search accelerator plugin for [Niwa](https://github.com/niwa-labs/niwa).

Offers `HISTORY_ACCELERATOR` to Niwa's history and sessions modules so cross-session search delegates supported canonical harnesses (`claude`, `codex`, `pi`, `grok`, `opencode`) to a local `cass` index while merging unsupported harnesses and recently updated sessions from Niwa's built-in SQLite + FTS5 index.

## Install

```sh
bun add @niwa-labs/niwa @niwa-labs/niwa-cass
```

## License

[MIT](LICENSE)
