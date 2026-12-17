# @niwa-labs/niwa-swarm

Multi-agent message-board swarm orchestration plugin for [Niwa](https://github.com/niwa-labs/niwa).

Coordinates concurrent independent swarm missions with a durable message board, sharded worker briefs, controlled build profiles, artifact storage, bounded cursor waits, a Cockpit board UI and companion `niwa-swarm` agent skill.

## Install

```sh
bun add @niwa-labs/niwa @niwa-labs/niwa-swarm
```

## Coordinator startup

`swarm.launch` keeps the standard direct launch behaviour by default. To start a separate coordinator,
pass `autoStartCoordinator: true` to both `swarm.preflight` and `swarm.launch`. Preflight checks the
pinned checkout, preset, supervisor registration and approved session model. Check `blocking` before
launch. The supervisor opens an idle session, binds its authenticated identity to the current
coordinator generation, then submits the goal. The coordinator chooses the team and reports the
result through `swarm.finish`. It can include a short owner-facing `summary` alongside `summaryRef`.

A direct session can instead use `coordinator: "current"` when the host permits this checkout
and profile. Swarm verifies the live session and its working directory. Closing the mission
detaches the session and leaves it running. The two coordinator options are mutually exclusive.

Configure either host policy independently. Both are opt-in.

```ts
const roots = [{ id: "project", local: "/src/project", profiles: ["standard"] }];
swarm({ devStart: { roots }, currentCoordinator: { roots } });
```

Only the registered `dev/start` builtin can use the DevStart policy. Swarm checks the journal
origin, exact root and profile, and limits status and cancellation to missions launched by that run.
An orchestrator can wait for `swarm.closed` filtered by mission with `after: 0`, then read
`swarm.status` for the terminal state and summary. This also covers a close that raced with subscription.
If the DevStart run fails, is cancelled, is superseded or reaches its deadline, Swarm closes
its unfinished missions. The host persists cleanup requests with its journal cursor for recovery.

Retry a launch with the same principal, key and parameters. Swarm reuses the durable supervisor
request after a restart. A host configured for manual supervision returns `state: "manual"` without
a run ID. Autonomous startup requires a real supervisor. An interrupted, unconfirmed session start
fails the mission and closes the supervisor's resources without launching a second coordinator.

## License

[MIT](LICENSE)
