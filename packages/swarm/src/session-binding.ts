import { and, eq } from "drizzle-orm";
import type { Caller, JournalReader } from "@niwa-labs/niwa/core";
import { SessionEnded, SessionMarked, SessionStarted } from "@niwa-labs/niwa/sessions/records";
import type { SwarmTx } from "./artifacts.ts";
import { SwarmDeniedError, SwarmDomainError } from "./contracts.ts";
import type { ModelSpec } from "./contracts.ts";
import {
  swarmCommandsTable, swarmGenerationsTable, swarmMembersTable, swarmMissionsTable, swarmWorkspacesTable,
} from "./db.ts";
import { emitSwarmRecord } from "./events.ts";
import { callerRun } from "./launch-policy.ts";
import { SwarmGenerationBound } from "./records.ts";

function denied(): never {
  throw new SwarmDeniedError("session-binding-denied", "No current authenticated Swarm session for this generation");
}

/** Derive the current mark from sessions-owned records. The session itself cannot nominate a mark. */
export function liveSession(journal: JournalReader | undefined, id: string, run?: string) {
  if (!journal) return denied();
  const started = journal.find({ type: SessionStarted.name, field: "id", equals: id }).at(-1);
  if (!started || (run && callerRun(started.actor) !== run)) return denied();
  const data = SessionStarted.schema.parse(started.data);
  const ended = journal.find({ type: SessionEnded.name, field: "session", equals: data.session, after: started.seq });
  const marked = journal.find({ type: SessionMarked.name, field: "session", equals: data.session }).at(-1);
  if (ended.length || !marked || marked.seq < started.seq) return denied();
  return { session: data.id, mark: SessionMarked.schema.parse(marked.data).mark, ref: data.session, cwd: data.cwd };
}

export function currentSession(journal: JournalReader | undefined, caller: Caller) {
  if (!journal || caller.kind !== "client" || caller.principal?.kind !== "session") return denied();
  const identity = String(caller.principal.id);
  const marked = journal.find({ type: SessionMarked.name, field: "mark", equals: identity }).at(-1);
  const ref = marked && SessionMarked.schema.parse(marked.data).session;
  const started = ref && journal.find({ type: SessionStarted.name, field: "session", equals: ref }).at(-1);
  const session = liveSession(journal, started ? SessionStarted.schema.parse(started.data).id : identity);
  if (identity !== session.session && identity !== session.mark) return denied();
  return session;
}

export function bindProvisionInTx(
  tx: SwarmTx,
  journal: JournalReader | undefined,
  actorId: string,
  run: string | undefined,
  input: { mission: string; epoch: number; id: string; fence: number; session: string; treeId?: string; cwd?: string },
  now: number,
): void {
  const { mission, epoch, id, fence } = input;
  const row = tx.select().from(swarmMissionsTable).where(eq(swarmMissionsTable.id, mission)).get();
  const cmd = tx.select().from(swarmCommandsTable)
    .where(and(eq(swarmCommandsTable.m, mission), eq(swarmCommandsTable.id, id))).get();
  if (!row || row.state !== "running" || row.epoch !== epoch || !cmd || cmd.kind !== "provision" ||
      cmd.state !== "claimed" || cmd.epoch !== epoch || cmd.fence !== fence || !cmd.gen || !cmd.member) {
    throw new SwarmDomainError({ status: "conflict", code: "stale-provision", message: "Inactive Swarm provision command" });
  }
  const payload = JSON.parse(cmd.payloadJson) as {
    memberId: string;
    startKey: string;
    workspaceId: string;
    forkSourceSession?: string;
  };
  const member = tx.select().from(swarmMembersTable).where(and(
    eq(swarmMembersTable.m, mission), eq(swarmMembersTable.id, payload.memberId),
  )).get();
  const generation = and(
    eq(swarmGenerationsTable.m, mission), eq(swarmGenerationsTable.member, payload.memberId),
    eq(swarmGenerationsTable.gen, cmd.gen), eq(swarmGenerationsTable.isCurrent, 1),
  );
  const gen = tx.select().from(swarmGenerationsTable).where(generation).get();
  if (!member || member.gen !== cmd.gen || member.name !== cmd.member || member.workspace !== payload.workspaceId ||
      !gen || gen.ended !== null || gen.startKey !== payload.startKey || member.state === "retiring" ||
      member.state === "killed" || member.state === "stopped") return denied();

  const session = liveSession(journal, input.session, run);
  if (payload.forkSourceSession && session.session === payload.forkSourceSession) return denied();
  if (gen.session === session.session && gen.mark === session.mark) return;
  if (gen.session !== null || gen.status !== "reserved") return denied();
  tx.update(swarmGenerationsTable)
    .set({ session: session.session, mark: session.mark, status: "bound", launched: now })
    .where(generation).run();
  if (input.treeId && member.workspace !== "ws_root") {
    tx.update(swarmWorkspacesTable).set({ treeId: input.treeId, ...(input.cwd ? { pathRef: input.cwd } : {}) })
      .where(and(eq(swarmWorkspacesTable.m, mission), eq(swarmWorkspacesTable.id, member.workspace))).run();
  }
  tx.update(swarmMembersTable).set({ state: "queued", lastActive: now, rev: member.rev + 1 })
    .where(and(eq(swarmMembersTable.m, mission), eq(swarmMembersTable.id, member.id))).run();
  const rev = row.rev + 1;
  tx.update(swarmMissionsTable).set({ rev, updated: now }).where(eq(swarmMissionsTable.id, mission)).run();
  const event = { mission, epoch, rev, actorId, commandId: id, at: now };
  emitSwarmRecord(tx, SwarmGenerationBound, {
    ...event, v: 1, member: member.name, gen: member.gen,
    session: session.session, model: JSON.parse(gen.model) as ModelSpec,
  }, { ...event, sections: ["roster"], entityIds: [`member:${member.name}`], actionable: false });
}
