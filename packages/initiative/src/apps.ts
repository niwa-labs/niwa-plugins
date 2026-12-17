import { appList, appPublish, appActivate, type AppPublishInput, type AppPublishOutput } from "@niwa-labs/niwa-apps/records";
import type { ActionRef } from "@niwa-labs/niwa/core";
import { documentFor } from "./document.ts";

const titles = {
  attention: "Внимание",
  assigned: "Поручено",
  results: "Результаты",
  apps: "Приложения",
  rin: "Сводка Rin",
};
export function initiativeApps(options: { personal?: boolean } = {}): AppPublishInput[] {
  return Object.entries(titles)
    .filter(([page]) => page !== "rin" || options.personal)
    .map(([page, title]) => ({
      id: "initiative-" + page,
      title,
      expectedHead: null,
      permissions: {
        actions:
          page === "apps"
            ? ["app.list", "initiative.view", "initiative.preview"]
            : page === "rin"
              ? ["rin.now", "initiative.view"]
              : page === "attention"
                ? ["initiative.view", "initiative.inbox", "initiative.preview"]
                : ["initiative.view"],
      },
      html: documentFor(page, title),
    }));
}

type Call = <I, O, In>(action: ActionRef<I, O, In>, input: In) => Promise<O>;
// Supply only digests previously returned by a successful installation. Never adopt user heads.
export async function installInitiativeApps(
  call: Call,
  options: { personal?: boolean; previous?: Readonly<Record<string, string>> } = {},
) {
  const current = new Map<string, { removed: boolean; head?: string; pendingApprovalCount?: number }>();
  let cursor: string | undefined;
  do {
    const page = await call(appList, { includeRemoved: true, cursor, limit: 100 });
    for (const entry of page.apps) current.set(entry.id, entry);
    cursor = page.nextCursor;
  } while (cursor);
  const published: AppPublishOutput[] = [],
    skipped: string[] = [];
  for (const bundle of initiativeApps(options)) {
    const old = current.get(bundle.id);
    const expected = options.previous?.[bundle.id];
    if (old ? old.removed || !expected || old.head !== expected || old.pendingApprovalCount : !!expected) {
      skipped.push(bundle.id);
      continue;
    }
    published.push(await call(appPublish, { ...bundle, expectedHead: expected ?? null }));
  }
  return { published, skipped };
}
export function rollbackInitiativeApp(call: Call, release: AppPublishOutput) {
  if (!release.previousVersion || release.status !== "active" || !release.id.startsWith("initiative-"))
    throw new Error("No active predecessor");
  return call(appActivate, { id: release.id, version: release.previousVersion, expectedHead: release.version });
}
