/**
 * Pure-server surface source, glance slice, and UI module manifest for `@niwa-labs/niwa-watch`.
 *
 * Strictly React-free: imports only `@niwa-labs/niwa/surface/contract` and server-side watch modules.
 * Keyed by watch `Subject` (`session:<harness> <native>` or `run:<id>`), invalidating on
 * `watch.stuck`, `watch.recovered`, tracked source records, and service ticks via `listen()`.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { StoredRecord } from "@niwa-labs/niwa/core";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Batch,
  type Change,
  type Commit,
  type Dispose,
  type Item,
  type Measure,
  type ReadContext,
  type ReadSnapshot,
  type ResolvedScope,
  type Severity,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import type { Model, Settings } from "./readings.ts";
import {
  Subject,
  WatchRecovered,
  WatchStuck,
  subjectTarget,
  tryRunSubject,
  trySessionSubject,
  type Reading,
  type WatchState,
} from "./records.ts";

export type WatchTickListener = (event: Change<Subject>, generation: number) => void;

/** Lightweight in-memory notification hub fired when the watch service ticks and readings change. */
export class WatchTickNotifier {
  #gen = 0;
  readonly #listeners = new Set<WatchTickListener>();

  generation(): number {
    return this.#gen;
  }

  notifyKeys(keys: readonly Subject[]): void {
    if (keys.length === 0) return;
    this.#gen += 1;
    const change: Change<Subject> = { kind: "keys", keys: [...new Set(keys)] };
    for (const listener of this.#listeners) {
      listener(change, this.#gen);
    }
  }

  notifyReset(): void {
    this.#gen += 1;
    const change: Change<Subject> = { kind: "reset" };
    for (const listener of this.#listeners) {
      listener(change, this.#gen);
    }
  }

  listen(emit: WatchTickListener): Dispose {
    this.#listeners.add(emit);
    return () => {
      this.#listeners.delete(emit);
    };
  }
}

export interface WatchSurfaceDeps {
  readonly sync: () => void;
  readonly model: Model;
  readonly settings: Settings;
  readonly tickNotifier: WatchTickNotifier;
  readonly uiEntry?: string;
}

export interface WatchSurfaceBundle {
  readonly anomaliesSource: Source<Subject, Reading, Reading>;
  readonly sources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
}

const ANOMALY_STATES = new Set<WatchState>(["stuck", "looping", "waiting-human"]);

function parseSessionField(raw: unknown): Subject | undefined {
  if (typeof raw === "string") {
    const parsed = Subject.safeParse(`session:${raw}`);
    return parsed.success ? parsed.data : undefined;
  }
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj["harness"] === "string" && typeof obj["native"] === "string") {
      return trySessionSubject(obj["harness"], obj["native"]);
    }
  }
  return undefined;
}

function actorRunSubject(actor: StoredRecord["actor"]): Subject | undefined {
  if (actor.kind === "client" && actor.principal?.kind === "run") {
    return tryRunSubject(actor.principal.id);
  }
  return undefined;
}

function extractAffectedSubject(
  rec: StoredRecord,
  model: Model,
): { readonly kind: "key"; readonly key: Subject } | { readonly kind: "reset" } | null {
  const type = rec.type;
  const obj = rec.data !== null && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : null;

  if (type === WatchStuck.name || type === WatchRecovered.name) {
    const parsed = obj !== null ? Subject.safeParse(obj["subject"]) : null;
    return parsed?.success ? { kind: "key", key: parsed.data } : null;
  }

  if (type.startsWith("session.") || type.startsWith("history.session.")) {
    const sub = obj !== null ? parseSessionField(obj["session"]) : undefined;
    return sub === undefined ? null : { kind: "key", key: sub };
  }

  if (
    type.startsWith("workflow.run.") ||
    type.startsWith("workflow.scope.") ||
    type.startsWith("workflow.phase.") ||
    type.startsWith("workflow.step.")
  ) {
    const run = obj !== null && typeof obj["run"] === "string" ? tryRunSubject(obj["run"]) : undefined;
    return run === undefined ? null : { kind: "key", key: run };
  }

  if (type === "git.head.moved") {
    const sub = (obj !== null ? parseSessionField(obj["session"]) : undefined) ?? actorRunSubject(rec.actor);
    return sub === undefined ? null : { kind: "key", key: sub };
  }

  if (type === "request.created") {
    const from = obj !== null && obj["from"] !== null && typeof obj["from"] === "object"
      ? (obj["from"] as Record<string, unknown>)
      : null;
    if (from !== null) {
      if (from["kind"] === "session" && typeof from["harness"] === "string" && typeof from["id"] === "string") {
        const sub = trySessionSubject(from["harness"], from["id"]);
        if (sub !== undefined) return { kind: "key", key: sub };
      }
      if (from["kind"] === "client" && typeof from["id"] === "string" && from["id"].startsWith("run:")) {
        const sub = tryRunSubject(from["id"].slice("run:".length));
        if (sub !== undefined) return { kind: "key", key: sub };
      }
    }
    const actorSub = actorRunSubject(rec.actor);
    return actorSub === undefined ? null : { kind: "key", key: actorSub };
  }

  if (type === "request.answered" || type === "request.cancelled" || type === "request.expired") {
    const id = obj !== null && typeof obj["id"] === "string" ? obj["id"] : undefined;
    if (id !== undefined) {
      const sub = model.subjectOfRequest(id);
      if (sub !== undefined) return { kind: "key", key: sub };
    }
    return { kind: "reset" };
  }

  if (type === "timer.sleep.requested") {
    const key = obj !== null && typeof obj["key"] === "string" ? obj["key"] : undefined;
    const run = actorRunSubject(rec.actor) ?? (key !== undefined ? tryRunSubject(key.split(":")[0] ?? "") : undefined);
    return run === undefined ? null : { kind: "key", key: run };
  }

  if (type === "timer.slept") {
    const key = obj !== null && typeof obj["key"] === "string" ? obj["key"] : undefined;
    if (key !== undefined) {
      const sub = model.subjectOfSleep(key) ?? tryRunSubject(key.split(":")[0] ?? "");
      if (sub !== undefined) return { kind: "key", key: sub };
    }
    return { kind: "reset" };
  }

  return null;
}

/** Parse a watch subject into its canonical entity kind and id. */
export function parseWatchSubject(
  subject: string,
): { readonly kind: "run"; readonly id: string } | { readonly kind: "session"; readonly id: string; readonly harness: string; readonly native: string } {
  if (subject.startsWith("run:")) {
    return { kind: "run", id: subject.slice("run:".length) };
  }
  const rest = subject.startsWith("session:") ? subject.slice("session:".length) : subject;
  const space = rest.indexOf(" ");
  const harness = space < 0 ? "" : rest.slice(0, space);
  const native = space < 0 ? rest : rest.slice(space + 1);
  return { kind: "session", id: rest, harness, native };
}

function severityOf(state: WatchState): Severity {
  if (state === "stuck") return "urgent";
  if (state === "looping") return "act";
  if (state === "waiting-human") return "notice";
  return "info";
}

/** Build the pure-server watch surface source, anomalies slice, and UI module manifest. */
export function createWatchSurface(deps: WatchSurfaceDeps): WatchSurfaceBundle {
  const { sync, model, settings, tickNotifier } = deps;
  const uiEntry = deps.uiEntry ?? fileURLToPath(new URL("./ui/index.tsx", import.meta.url));

  const anomaliesSource = defineSource<Subject, Reading, Reading>({
    id: "watch.anomalies",
    warmPartitions: ["default"],
    key: (row) => row.subject,
    affected(commit: Commit): readonly Change<Subject>[] {
      const keys = new Set<Subject>();
      let needsReset = false;
      for (const rec of commit.records) {
        const res = extractAffectedSubject(rec, model);
        if (res === null) continue;
        if (res.kind === "reset") needsReset = true;
        else keys.add(res.key);
      }
      if (needsReset) return [{ kind: "reset" }];
      return keys.size === 0 ? [] : [{ kind: "keys", keys: [...keys] }];
    },
    snapshot(_partition: string, at: ReadSnapshot): Batch<Reading> {
      sync();
      const rows = model.readings(at.at, settings);
      const gen = tickNotifier.generation();
      return { rows, rev: `seq:${String(at.seq)}:gen:${String(gen)}`, observedAt: at.at };
    },
    lookup(keys: readonly Subject[], at: ReadSnapshot): Batch<Reading> {
      const gen = tickNotifier.generation();
      if (keys.length === 0) {
        return { rows: [], rev: `seq:${String(at.seq)}:gen:${String(gen)}`, observedAt: at.at };
      }
      sync();
      const rows: Reading[] = [];
      for (const key of keys) {
        const reading = model.readingOf(key, at.at, settings);
        if (reading !== undefined) rows.push(reading);
      }
      return { rows, rev: `seq:${String(at.seq)}:gen:${String(gen)}`, observedAt: at.at };
    },
    listen: (emit) => tickNotifier.listen(emit),
    generation: () => tickNotifier.generation(),
    visible(auth: ReadContext, row: Reading): Reading | null {
      if (!auth.isOwner && !auth.canCall("watch.list") && !auth.canCall("watch.get", subjectTarget(row.subject))) {
        return null;
      }
      return row;
    },
    inScope(scope: ResolvedScope): boolean {
      return scope.kind !== "empty";
    },
  });

  const anomaliesSlice = defineSlice<Reading>({
    id: "watch.anomalies",
    source: anomaliesSource,
    title: "Watch Anomalies",
    more: target.screen("watch.anomalies"),
    scopeMode: "any",
    globalUrgent: true,
    select: (row) => ANOMALY_STATES.has(row.state),
    project(row: Reading, ctx: SliceContext): Item {
      const parsed = parseWatchSubject(row.subject);
      const isPublic = ctx.audience === "publicLine";
      const label =
        parsed.kind === "run"
          ? isPublic
            ? "workflow run"
            : `run ${parsed.id}`
          : isPublic
            ? "session"
            : `session ${parsed.harness ? `${parsed.harness}/` : ""}${parsed.native}`;

      const stateLabel =
        row.state === "stuck"
          ? `Stuck${row.kind ? ` (${row.kind})` : ""}`
          : row.state === "looping"
            ? "Looping"
            : "Waiting for owner";

      const measures: Measure[] = [
        { kind: "time", at: row.since, meaning: "since", label: row.state },
        { kind: "time", at: row.last, meaning: "since", label: "last activity" },
        { kind: "phase", name: row.kind ?? row.state },
      ];

      const openTarget =
        parsed.kind === "run"
          ? target.entity("run", parsed.id)
          : target.entity("session", parsed.id);

      return {
        id: `watch.anomaly:${row.subject}`,
        subject:
          parsed.kind === "run"
            ? { kind: "run", id: parsed.id }
            : { kind: "session", id: parsed.id },
        severity: severityOf(row.state),
        short: `${row.state} ${label}`,
        title: `${stateLabel}: ${label}`,
        subtitle:
          row.kind !== undefined
            ? `Condition: ${row.kind}`
            : row.state === "waiting-human"
              ? "Blocked on human decision or input"
              : row.state,
        origin: "system",
        measures,
        open: openTarget,
        commands: ["watch.get", "watch.list"],
        slice: "watch.anomalies",
        ...(parsed.kind === "run" ? { run: parsed.id } : { session: parsed.id }),
        sortAt: row.since,
      };
    },
  });

  const uiModule = defineUiModule({
    id: "watch",
    entry: uiEntry,
    screens: [
      {
        id: "watch.anomalies",
        title: "Watch",
        description: "Live liveness monitoring, stuck/looping anomalies, and incident history",
        params: z.object({
          state: z.string().optional(),
          kind: z.enum(["run", "session"]).optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["watch.list", "watch.get"],
      },
    ],
  });

  return {
    anomaliesSource,
    sources: [anomaliesSource],
    slices: [anomaliesSlice],
    uiModule,
  };
}
