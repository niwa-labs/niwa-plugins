import type { NiwaClient } from "@niwa-labs/niwa/ui";
import { streamSessionLive, type SessionStreamEvent } from "./client.ts";
import type { MemberView } from "./contracts.ts";
import { bubbleText } from "./text.ts";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? (value as Fields) : {};
}

function toolName(value: unknown) {
  const name = typeof value === "string" ? value : fields(value).tool ?? fields(value).name;
  return typeof name === "string" && /^[\w.:-]{1,64}$/.test(name) ? name : "";
}

export interface Activity {
  speech: string;
  speaking: boolean;
  tool: string;
  recent: string[];
}

type StreamMember = Pick<MemberView, "state" | "session" | "id" | "activeTool" | "recentTools" | "wait">;

export function snapshotActivity(member: StreamMember): Activity {
  const working = member.state === "working" && member.wait?.kind !== "operation-wait";
  return {
    speech: "",
    speaking: false,
    tool: working ? toolName(member.activeTool) : "",
    recent:
      working && Array.isArray(member.recentTools)
        ? member.recentTools.slice(-3).map(toolName).filter(Boolean)
        : [],
  };
}

// Keep raw chunks private to one generation. Only sanitized snapshots reach React.
export function activityReader(initial: Activity) {
  let activity = initial;
  let buffer = "";
  const pending = new Map<string, string>();
  const completed = new Set<string>();

  function tool(data: Fields, result: boolean) {
    const id = typeof data.callId === "string" ? data.callId.slice(0, 128) : "";
    if (id && completed.has(id)) return;
    const name = toolName(data) || pending.get(id) || (result ? activity.tool : "");
    if (!name) return;
    if (result) {
      if (id) {
        completed.add(id);
        if (completed.size > 64) completed.delete(completed.values().next().value!);
      }
      pending.delete(id);
    } else {
      pending.set(id, name);
      if (pending.size > 16) pending.delete(pending.keys().next().value!);
    }
    buffer = "";
    activity = {
      ...activity,
      speaking: false,
      tool: Array.from(pending.values()).at(-1) ?? "",
      recent: result ? [...activity.recent, name].slice(-3) : activity.recent,
    };
  }

  return (event: SessionStreamEvent) => {
    const record = event?.kind === "record" ? event.record : undefined;
    const raw = event?.kind === "frame" ? event.data : record?.data;
    const envelope = fields(raw);
    const data = event.kind === "frame" && envelope.event ? fields(envelope.event) : envelope;
    const channel =
      event?.kind === "frame"
        ? event.channel
        : typeof record?.type === "string"
          ? record.type.replace(/^session\./, "")
          : "";
    if (typeof channel !== "string") return activity;
    if (channel === "tool.delta" || channel === "session.tool.delta") {
      const entries = Array.isArray(data.entries) ? data.entries.slice(-64) : [data];
      for (const entry of entries) {
        const item = fields(entry);
        if (item.status === "pending" || item.status === "running") tool(item, false);
        else if (item.status === "done" || item.status === "failed") tool(item, true);
      }
      return activity;
    }
    if (record && channel === "activity" && toolName(data) && !activity.tool) {
      activity = { ...activity, recent: [...activity.recent, toolName(data)].slice(-3) };
      return activity;
    }
    if (
      record &&
      ![
        "assistant",
        "message",
        "text",
        "delta",
        "text.delta",
        "assistant.delta",
        "tool",
        "tool-call",
        "tool-result",
      ].includes(channel)
    ) {
      return activity;
    }
    const kind = data.kind ?? data.type ?? (channel.startsWith("session:") ? "delta" : channel);
    if (
      kind === "tool-call" ||
      kind === "tool-result" ||
      channel === "tool" ||
      channel === "tool-call" ||
      channel === "tool-result"
    ) {
      const finished =
        typeof data.status === "string" &&
        ["done", "failed", "ok", "error", "stopped"].includes(data.status);
      tool(data, kind === "tool-result" || channel === "tool-result" || finished);
      return activity;
    }
    if (data.role && data.role !== "assistant") return activity;
    if (
      kind !== "assistant" &&
      kind !== "text" &&
      kind !== "delta" &&
      kind !== "assistant.delta" &&
      kind !== "text.delta" &&
      !(kind === "message" && data.role === "assistant")
    ) {
      return activity;
    }
    const chunk =
      typeof raw === "string" ? raw : data.text ?? fields(data.delta).text ?? data.delta ?? data.content;
    if (typeof chunk !== "string" || !chunk) return activity;
    // Assistant records may repeat the complete text already delivered as deltas.
    if (
      (record && !data.delta && (kind === "assistant" || kind === "message")) ||
      (kind === "assistant" && buffer && chunk.startsWith(buffer))
    ) {
      buffer = "";
    }
    buffer += chunk.slice(0, 4096 - buffer.length);
    const speech = bubbleText(buffer);
    activity = { ...activity, speech, speaking: !!speech, tool: "" };
    return activity;
  };
}

export function streamSlots(members: readonly StreamMember[]) {
  const slots = new Set<string>();
  for (const m of members) {
    if (m.state === "working" && m.session && m.wait?.kind !== "operation-wait") slots.add(m.id);
    if (slots.size === 6) break;
  }
  return slots;
}

// One subscription per mounted slot. React disposes removed keys before starting
// replacements. Coalesce token bursts and expire the speaking pose during silence.
export function watchActivity(
  client: NiwaClient,
  session: string,
  initial: Activity,
  publish: (value: Activity) => void,
  subscribe?: (session: string, fn: (event: SessionStreamEvent) => void) => () => void,
) {
  const read = activityReader(initial);
  let live = true;
  let value = initial;
  let paint: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  const doSub = subscribe ?? ((s, fn) => streamSessionLive(client, s, fn));
  const stop = doSub(session, (event) => {
    if (!live) return;
    const next = read(event);
    if (next === value) return;
    value = next;
    clearTimeout(silence);
    if (value.speaking) {
      silence = setTimeout(() => {
        if (live) publish({ ...value, speaking: false });
      }, 2600);
    }
    paint ??= setTimeout(() => {
      paint = undefined;
      if (live) publish(value);
    }, 60);
  });
  return () => {
    live = false;
    clearTimeout(paint);
    clearTimeout(silence);
    stop();
  };
}
