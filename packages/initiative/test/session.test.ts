import { test, expect } from "bun:test";
import { actionName } from "@niwa-labs/niwa/core";
import { createNiwa, tempHome, connectAsOwner, sessions, fakeHarness, FAKE_HARNESS, openBoxes } from "@niwa-labs/niwa/testing";
import { sessionObserver } from "../src/index.ts";

test("the observer uses an isolated Niwa session.ask and ends it after the answer", async () => {
  const home = await tempHome(),
    host = createNiwa({ home: home.path });
  const { instance, control } = fakeHarness({ answer: { kind: "quiet" } });
  const binding = {
    control,
    instance: { ...instance, sides: { control: { ...instance.sides.control!, tools: { allow: true, niwaOnly: false } } } },
  };
  host.use(sessions({ harnesses: [binding], sandbox: openBoxes() }));
  try {
    await host.serve();
    const owner = await connectAsOwner(home.path);
    try {
      const calls: string[] = [];
      const analyze = sessionObserver({
        harness: FAKE_HARNESS,
        cwd: home.path,
        call: (name, input) => {
          calls.push(name);
          return owner.call(actionName(name), input);
        },
      });
      expect(
        await analyze(
          { namespace: "fixture", user: "alice" },
          { evidence: [{ id: "e1", topic: "work", source: "fixture.one", evidence: "Backlog" }] },
        ),
      ).toEqual({ kind: "quiet" });
      expect(calls).toEqual(["session.start", "session.ask", "session.end"]);
      expect(control.asked).toHaveLength(1);
      expect(control.asked[0]).toContain("Backlog");
    } finally {
      await owner.close();
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 20000);
