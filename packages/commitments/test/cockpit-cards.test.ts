// The commitment cards: which ring each status is drawn with, and which commitments a card can still cancel.

import { expect, test } from "bun:test";

import { CommitmentStatus } from "../src/actions.ts";
import { RING, canCancel, cancellable, commitmentsByStatus } from "../src/ui/cards.ts";

test("a commitment can be cancelled until it ends", () => {
  expect(CommitmentStatus.options.filter(cancellable)).toEqual(["proposed", "open", "due"]);
});

test("open commitments show nearest deadlines first and completed ones stay in the history", () => {
  const { open, history } = commitmentsByStatus([
    { id: "no deadline", status: "open" },
    { id: "already kept", status: "kept", due: 2 },
    { id: "later", status: "proposed", due: 30 },
    { id: "now", status: "due", due: 10 },
  ] as const);
  expect(open.map(({ id }) => id)).toEqual(["now", "later", "no deadline"]);
  expect(history.map(({ id }) => id)).toEqual(["already kept"]);
});

test("every status has a ring, and an ended one is not drawn as still going", () => {
  expect(Object.keys(RING).sort()).toEqual([...CommitmentStatus.options].sort());
  expect(RING.kept).toBe("done");
  expect(RING.missed).toBe("failed");
  expect(RING.cancelled).toBe("stopped");
  expect(RING.due).toBe("running");
});

test("a card offers a cancel to the viewer who may call it and could be let", () => {
  const owner = { isOwner: true, allowedActions: ["commitment.cancel"] };
  const agent = { isOwner: false, allowedActions: ["commitment.cancel"] };
  const reader = { isOwner: false, allowedActions: ["commitment.list"] };
  expect(canCancel({ canCancel: true }, owner)).toBe(true);
  expect(canCancel({ canCancel: false }, agent)).toBe(false);
  expect(canCancel({ canCancel: undefined }, agent)).toBe(false);
  expect(canCancel({ canCancel: true }, agent)).toBe(true);
  expect(canCancel({ canCancel: true }, reader)).toBe(false);
});
