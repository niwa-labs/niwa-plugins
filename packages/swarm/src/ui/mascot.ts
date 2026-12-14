import type { MemberView } from "./contracts.ts";

const bodies = ["bean", "bot", "owl", "cat", "mushroom", "star", "acorn"] as const;
const colors = ["#68e1ef", "#87e8ae", "#ffcb69", "#c2a6ff", "#ff9988", "#87bcff"] as const;
const eyes = ["sparkle", "sleepy", "happy", "wide", "focused"] as const;

export function mascot(mission: string, name: string, role: string) {
  let seed = 2166136261;
  for (const c of JSON.stringify([mission, name, role])) {
    seed = Math.imul(seed ^ c.codePointAt(0)!, 16777619);
  }
  // Avalanche before drawing independent traits, especially for numbered siblings.
  seed = Math.imul(seed ^ (seed >>> 16), 0x7feb352d);
  seed = Math.imul(seed ^ (seed >>> 15), 0x846ca68b);
  seed = (seed ^ (seed >>> 16)) >>> 0;
  return {
    seed,
    body: bodies[seed % bodies.length]!,
    color: colors[(seed >>> 6) % colors.length]!,
    eyes: eyes[(seed >>> 10) % eyes.length]!,
    tuft: (seed >>> 14) % 3,
    smile: (seed >>> 18) % 3,
    phase: (seed >>> 24) % 5,
  };
}

const actions = {
  read: "read grep glob search find list web fetch inspect",
  edit: "write edit patch create delete",
  run: "run bash shell exec build cargo bun test lean check",
  board: "post message send decision capture",
};
export type Mood =
  | keyof typeof actions
  | "speaking"
  | "thinking"
  | "waiting"
  | "operation-wait"
  | "blocked"
  | "done"
  | "killed";

export function toolMood(tool: string): Mood {
  const words = tool.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z]+/);
  for (const word of words) {
    for (const key of Object.keys(actions) as (keyof typeof actions)[]) {
      if (actions[key].split(" ").includes(word)) return key;
    }
  }
  return "thinking";
}

export function memberMood(member: Pick<MemberView, "state" | "wait">, tool = "", speaking = false): Mood {
  if (member.state === "retiring" || member.state === "killed") return "killed";
  if (member.state === "operation-wait" || member.wait?.kind === "operation-wait") return "operation-wait";
  if (member.state === "blocked") return "blocked";
  if (member.state === "stopped") return "done";
  if (member.state !== "working") return "waiting";
  return tool ? toolMood(tool) : speaking ? "speaking" : "thinking";
}
