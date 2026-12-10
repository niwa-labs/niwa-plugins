// The host lists the memory module and a share question is found among what waits for the owner.

import { afterEach, expect, test } from "bun:test";
import { actionName } from "@niwa-labs/core";

import { shareQuestions } from "../src/cockpit/notes.ts";
import { bob, closeAll, memoryHost, owner, rin, until } from "./fixtures/host.ts";

afterEach(closeAll);

test("the plugin offers its page to the cockpit", async () => {
  const host = await memoryHost();
  const catalog = (await host.host.call(actionName("niwa.cockpit.catalog"), {})) as { modules: Array<{ id: string; plugin: string }> };
  expect(catalog.modules).toContainEqual(expect.objectContaining({ id: "memory", plugin: "memory" }));
});

test("a note about the owner that another agent wanted is a question waiting for him, found for the memory that asked", async () => {
  const host = await memoryHost({}, { agents: [{ name: "rin", harness: "h", prompt: "p" }, { name: "bob", harness: "h", prompt: "p" }] });
  const note = await host.as<{ note: string }>(rin, "memory.note", { text: "He is on leave in May.", about: "owner", source: { kind: "session", session: "claude s-1", upto: "l-3" } });
  await host.as(bob, "memory.context", { memory: "rin", query: "leave May", purpose: "to plan the week" });
  await until(host, "request.created");

  const { requests } = await host.as<{ requests: Parameters<typeof shareQuestions>[0] }>(owner, "request.open", { includeInput: true });
  const found = shareQuestions(requests, "rin");
  expect(found).toHaveLength(1);
  expect(found[0]?.title).toBe("May agent bob be told what agent rin remembers about you?");
  // What waits for him names the note; its text is read when it is shown, not kept in the question.
  expect(found[0]?.detail).not.toContain("He is on leave in May.");
  expect(found[0]?.reference).toEqual({ memory: "rin", note: note.note, revision: 1 });
  expect(found[0]?.purpose).toBe("to plan the week");
  expect(note.note).toMatch(/^note-/);
  expect(shareQuestions(requests, "bob")).toEqual([]);
});
