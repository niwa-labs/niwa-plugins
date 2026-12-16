/**
 * The watch plugin: what every session and run is doing, read from the journal, and a record when
 * one of them is stuck and when it is not any more.
 *
 * - **watch.get** and **watch.list** read the state of subjects now.
 * - **watch.stuck** and **watch.recovered** are written by a service that looks at the journal on
 *   a clock, persisting active stuck flags atomically in `watch_flags` alongside journal records.
 *
 * Records are read with an incremental cursor query by type name (`readings.ts`) and not through
 * `api.on`: silence is the absence of a record, so a handler per record could not see it.
 */

import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { action, decodeCursor, encodeCursor, hashCursorFilter, resolveQuery } from "@niwa-labs/niwa/core";
import type { StoredRecord } from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin, PluginMigration } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";

import { DEFAULT_SETTINGS, Model, SOURCES, transitions } from "./readings.ts";
import type { OpenFlag, Settings } from "./readings.ts";
import { WATCH_TYPES, WatchRecovered, WatchStuck, watchGet, watchList } from "./records.ts";
import type { Reading, StuckKind, Subject, WatchKind, WatchState, WatchStateCounts } from "./records.ts";
import { WatchTickNotifier, createWatchSurface } from "./surface.ts";

export * from "./records.ts";
export type { Settings } from "./readings.ts";

/** Drizzle table persisting active stuck flags across host restarts. */
export const watchFlagsTable = sqliteTable("watch_flags", {
  subject: text("subject").primaryKey(),
  kind: text("kind").notNull(),
  since: integer("since").notNull(),
  last: integer("last").notNull(),
});

const WATCH_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_watch_flags",
    sql: `
CREATE TABLE IF NOT EXISTS watch_flags (
  subject TEXT    PRIMARY KEY,
  kind    TEXT    NOT NULL,
  since   INTEGER NOT NULL,
  last    INTEGER NOT NULL
);
`,
  },
];

/** The limits of the watch; what is not given is the default. Durations are milliseconds. */
export interface WatchOptions extends Partial<Settings> {
  /** How often the service looks. Default: 15 seconds. */
  readonly tick?: number;
}

/** A subject the watch does not follow: no record named it, or it has ended. */
export class UnknownSubject extends Error {
  override name = "UnknownSubject";
  constructor(readonly subject: string) {
    super(`the watch does not follow ${subject}: no session or run of that name is working`);
  }
}

const DEFAULT_TICK = 15_000;
const DEFAULT_WATCH_LIST_LIMIT = 20;
const WatchCursorKeySchema = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative(), z.string().min(1)]);

function statePriority(state: WatchState, prioritizeTroubled: boolean): number {
  if (!prioritizeTroubled) return 0;
  if (state === "stuck") return 0;
  if (state === "looping") return 1;
  if (state === "waiting-human") return 2;
  return 3;
}

function matchesKind(subject: Subject, kind: WatchKind | undefined): boolean {
  if (kind === undefined) return true;
  return kind === "run" ? subject.startsWith("run:") : subject.startsWith("session:");
}

function compareWatchKey(a: readonly [number, number, string], b: readonly [number, number, string]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return b[1] - a[1];
  return a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0;
}

function watchKeyOf(reading: Reading, prioritizeTroubled: boolean): readonly [number, number, string] {
  return [statePriority(reading.state, prioritizeTroubled), reading.last, reading.subject];
}

function settingsOf(options: WatchOptions): Settings {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...stripped(options) };
  for (const [name, value] of Object.entries({ ...settings, tick: options.tick ?? DEFAULT_TICK })) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`the watch setting "${name}" must be a positive whole number, got ${String(value)}`);
  }
  return settings;
}

/** The options that were given, without the ones left undefined. */
function stripped(options: WatchOptions): Partial<Settings> {
  const { tick: _tick, ...rest } = options;
  return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) as Partial<Settings>;
}

/** The watch plugin. */
export function watch(options: WatchOptions = {}): Plugin {
  const settings = settingsOf(options);
  const tick = options.tick ?? DEFAULT_TICK;

  return plugin("watch", (api) => {
    api.db.migrate(WATCH_MIGRATIONS);
    api.declare(...WATCH_TYPES);

    const model = new Model();
    let cursor = 0;
    let clock: (() => number) | undefined;
    const now = (): number => clock?.() ?? Date.now();
    const tickNotifier = new WatchTickNotifier();

    /** Fold the records written since the last look. */
    const sync = (): void => {
      const rows: StoredRecord[] = api.journal?.()?.query(resolveQuery({ types: SOURCES, from: cursor })) ?? [];
      for (const row of rows) {
        model.apply(row);
        cursor = row.seq;
      }
    };

    const surface = createWatchSurface({ sync, model, settings, tickNotifier });
    for (const src of surface.sources) api.offer(SURFACE_SOURCE, src);
    for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, surface.uiModule);

    const readOpenFlags = (): ReadonlyMap<Subject, OpenFlag> => {
      if (!api.db.open) return model.flags();
      const rows = api.db.client.select().from(watchFlagsTable).all();
      const map = new Map<Subject, OpenFlag>();
      for (const row of rows) {
        map.set(row.subject as Subject, { kind: row.kind as StuckKind, since: row.since, last: row.last });
      }
      return map;
    };

    api.service((ctx) => {
      clock = () => ctx.now();
      model.startedAt(ctx.now());
      let stopped = false;
      let cancel = (): void => {};
      const lastStates = new Map<Subject, string>();

      const look = async (): Promise<void> => {
        sync();
        const nextList = transitions(readOpenFlags(), model.readings(ctx.now(), settings));
        if (nextList.length > 0 && api.db.open) {
          api.db.transaction((tx) => {
            for (const next of nextList) {
              if (next.type === "stuck") {
                const data = next.data;
                tx.emit(WatchStuck, data);
                tx.insert(watchFlagsTable)
                  .values({ subject: data.subject, kind: data.kind, since: data.since, last: data.last })
                  .onConflictDoUpdate({
                    target: watchFlagsTable.subject,
                    set: { kind: data.kind, since: data.since, last: data.last },
                  })
                  .run();
              } else {
                const data = next.data;
                tx.emit(WatchRecovered, data);
                tx.delete(watchFlagsTable).where(eq(watchFlagsTable.subject, data.subject)).run();
              }
            }
          });
        }
        sync();
        const after = model.readings(ctx.now(), settings);
        const changed = new Set<Subject>(nextList.map((t) => t.data.subject));
        const seenNow = new Set<Subject>();
        for (const reading of after) {
          seenNow.add(reading.subject);
          const sig = `${reading.state}:${reading.kind ?? ""}`;
          if (lastStates.get(reading.subject) !== sig) {
            changed.add(reading.subject);
            lastStates.set(reading.subject, sig);
          }
        }
        for (const subject of [...lastStates.keys()]) {
          if (!seenNow.has(subject)) {
            changed.add(subject);
            lastStates.delete(subject);
          }
        }
        if (changed.size > 0) tickNotifier.notifyKeys([...changed]);
      };

      const arm = (): void => {
        cancel = ctx.schedule(ctx.now() + tick, async () => {
          try {
            await look();
          } catch (error) {
            // A host that is closing has no journal to write to; anything else is a real failure.
            if (api.journal?.() !== undefined && !stopped) throw error;
          } finally {
            if (!stopped) arm();
          }
        });
      };
      arm();
      return () => {
        stopped = true;
        cancel();
      };
    });

    api.action(
      action(watchGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          sync();
          const reading = model.readingOf(input.subject, now(), settings);
          if (reading === undefined) throw new UnknownSubject(input.subject);
          return reading;
        },
      }),
    );

    api.action(
      action(watchList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const limit = input.limit ?? DEFAULT_WATCH_LIST_LIMIT;
          const prioritizeTroubled = input.state === undefined;
          const filterHash = hashCursorFilter({ state: input.state, kind: input.kind });
          const cursorKey =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: watchList.name,
                  filterHash,
                  keySchema: WatchCursorKeySchema,
                }).key;

          sync();
          const allReadings = model.readings(now(), settings).filter((one) => matchesKind(one.subject, input.kind));
          const counts: WatchStateCounts = {};
          for (const one of allReadings) {
            counts[one.state] = (counts[one.state] ?? 0) + 1;
          }

          const filtered =
            input.state === undefined
              ? allReadings
              : allReadings.filter((one) => one.state === input.state);

          filtered.sort((a, b) => compareWatchKey(watchKeyOf(a, prioritizeTroubled), watchKeyOf(b, prioritizeTroubled)));

          const afterCursor =
            cursorKey === undefined
              ? filtered
              : filtered.filter((one) => compareWatchKey(watchKeyOf(one, prioritizeTroubled), cursorKey) > 0);

          const hasMore = afterCursor.length > limit;
          const subjects = hasMore ? afterCursor.slice(0, limit) : afterCursor;
          const last = subjects.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({
                  a: watchList.name,
                  f: filterHash,
                  k: watchKeyOf(last, prioritizeTroubled),
                })
              : undefined;

          return {
            subjects,
            counts,
            ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
          };
        },
      }),
    );

    api.summarize(() => {
      sync();
      const counts: Record<string, number> = {};
      for (const one of model.readings(now(), settings)) counts[one.state] = (counts[one.state] ?? 0) + 1;
      return counts;
    });
  }, { summary: "Session and run liveness and stall state" });
}
