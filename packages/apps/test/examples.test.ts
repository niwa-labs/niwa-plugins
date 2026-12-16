import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { action, actionName, actionRef } from "@niwa-labs/niwa/core";
import { kvGet, kvSet } from "@niwa-labs/niwa/kv/records";
import { createNiwa, kv, plugin, tempHome, testClock, workflow } from "@niwa-labs/niwa/testing";
import { workflowCheck } from "@niwa-labs/niwa/workflow/records";

import { appActivate, appGet, appKvNamespace, appPublish, apps } from "../src/index.ts";

const EXAMPLES_DIR = resolve(fileURLToPath(new URL("../examples", import.meta.url)));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

// Minimal forge read actions matching `@niwa-labs/niwa-forge`'s exact strict wire contracts so
// `examples/pr-review/workflows/review.ts` can be checked and executed end-to-end without
// violating `@niwa-labs/niwa-apps` -> `@niwa-labs/niwa-forge` package boundaries.
const RepoName = z.strictObject({
  host: z.string().min(1),
  path: z.string().min(1),
});
const Repo = z.strictObject({
  host: z.string().min(1),
  path: z.string().min(1),
  projectId: z.number().int().positive(),
});
const PrRef = z.strictObject({
  repo: Repo,
  number: z.number().int().positive(),
});
const Sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const ChecksState = z.enum(["none", "pending", "green", "red"]);

const forgePrReadRef = actionRef("forge.pr.read", {
  description: "Read PR metadata",
  input: z.strictObject({
    repo: RepoName,
    number: z.number().int().positive(),
    landing: z.boolean().optional(),
  }),
  output: z.strictObject({
    pr: PrRef,
    state: z.enum(["open", "merged", "closed", "locked"]),
    title: z.string(),
    branch: z.string().min(1),
    base: z.string().min(1),
    head: Sha,
    draft: z.boolean(),
    author: z.string().optional(),
    mergeSha: Sha.optional(),
    autoMerge: z.boolean(),
    webUrl: z.string().optional(),
  }),
});

const forgeChecksReadRef = actionRef("forge.checks.read", {
  description: "Read aggregate CI check status",
  input: z.strictObject({
    repo: RepoName,
    number: z.number().int().positive(),
  }),
  output: z.strictObject({
    pr: PrRef,
    head: Sha,
    state: ChecksState,
    pipeline: z.number().int().positive().optional(),
  }),
});

const mockAgentAction = action("session.start.fake", {
  description: "Deterministic fake agent session for example workflow E2E tests",
  input: z.object({
    prompt: z.union([z.string(), z.unknown()]).optional(),
    harness: z.string().optional(),
    label: z.string().optional(),
    schema: z.unknown().optional(),
  }),
  output: z.unknown(),
  recovery: "repeat",
  effect: "read",
  world: "niwa",
  run: ({ prompt }) => {
    const text = typeof prompt === "string" ? prompt : "";
    expect(text).toContain("Fix token refresh race");
    expect(text).toContain("CI checks: green");
    return {
      verdict: "approve",
      summary: "Looks clean: token refresh locking is straightforward and CI is green.",
      highlights: ["Mutex guards refresh rotation", "Regression test covers concurrent expiry"],
    };
  },
});

function mockForgePlugin() {
  const head = "a".repeat(40);
  return plugin("forge-stub", (api) => {
    api.action(mockAgentAction);
    api.action(
      action(forgePrReadRef, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: ({ repo, number }) => ({
          pr: { repo: { ...repo, projectId: 7 }, number },
          state: "open" as const,
          title: "Fix token refresh race",
          branch: "fix/refresh-race",
          base: "main",
          head,
          draft: false,
          author: "alice",
          autoMerge: false,
          webUrl: `https://${repo.host}/${repo.path}/-/merge_requests/${number}`,
        }),
      }),
    );
    api.action(
      action(forgeChecksReadRef, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: ({ repo, number }) => ({
          pr: { repo: { ...repo, projectId: 7 }, number },
          head,
          state: "green" as const,
          pipeline: 91,
        }),
      }),
    );
  });
}

test("reference apps obey zero-server, zero-localStorage, zero-hardcoded-URL rules", () => {
  const filesToAudit = [
    join(EXAMPLES_DIR, "commitments-board", "index.html"),
    join(EXAMPLES_DIR, "workflow-launcher", "index.html"),
    join(EXAMPLES_DIR, "workflow-launcher", "app.tsx"),
    join(EXAMPLES_DIR, "workflow-launcher", "schema-utils.ts"),
    join(EXAMPLES_DIR, "pr-review", "index.html"),
    join(EXAMPLES_DIR, "pr-review", "workflows", "review.ts"),
  ];
  for (const file of filesToAudit) {
    expect(existsSync(file), file).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text, `${file} must not use localStorage`).not.toContain("localStorage");
    expect(text, `${file} must not touch document.cookie`).not.toContain("document.cookie");
    expect(text, `${file} must not hardcode localhost`).not.toMatch(/https?:\/\/(?:localhost|127\.0\.0\.1)/);
  }
  // All three HTML entries load the shared Cockpit theme tokens.
  for (const app of ["commitments-board", "workflow-launcher", "pr-review"]) {
    const html = readFileSync(join(EXAMPLES_DIR, app, "index.html"), "utf8");
    expect(html, `${app}/index.html`).toContain("/a/_/niwa.css");
  }
});

test("Level 0 commitments-board publishes cleanly as a single HTML file and as a directory", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  host.use(kv(), apps(), workflow());
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  const filePath = join(EXAMPLES_DIR, "commitments-board", "index.html");
  const pub = await host.call(appPublish, { id: "commitments-board", file: filePath });

  expect(pub.title).toBe("Commitments & Notes");
  expect(pub.entry).toBe("index.html");
  expect(pub.fileCount).toBe(1);
  expect(pub.workflows).toEqual({});
  expect(pub.changed).toBe(true);

  const html = readFileSync(filePath, "utf8");
  expect(html).toContain("commitment.list");
  expect(html).toContain("commitment.done");
  expect(html).toContain("memory.list");
  expect(html).toContain("memory.search");
  expect(html).toContain('niwa.records.on({ types: ["commitment.*", "memory.*"] }');
});

test("Level 1 workflow-launcher publishes cleanly and bundles app.tsx with shared react & @niwa-labs/ui-kit externals", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  host.use(kv(), apps(), workflow());
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  const dir = join(EXAMPLES_DIR, "workflow-launcher");
  const pub = await host.call(appPublish, { id: "workflow-launcher", dir });

  expect(pub.title).toBe("Workflow Launcher");
  expect(pub.entry).toBe("index.html");
  expect(pub.pinned).toBe(true);
  expect(pub.workflows).toEqual({});

  const detail = await host.call(appGet, { id: "workflow-launcher", detail: "full" });
  expect(Object.keys(detail.bundleFiles ?? {}).sort()).toEqual([
    "app.json",
    "app.tsx",
    "index.html",
    "schema-utils.ts",
    "styles.css",
  ]);

  // Verify `app.tsx` compiles cleanly to browser ESM with Cockpit's shared module externals.
  const built = await Bun.build({
    throw: false,
    entrypoints: [join(dir, "app.tsx")],
    target: "browser",
    format: "esm",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "@niwa-labs/niwa/ui-kit"],
    jsx: { runtime: "automatic", importSource: "react", development: false },
  });
  expect(built.success, built.logs.map((l) => l.message).join("\n")).toBe(true);
  const code = await built.outputs[0]!.text();
  const imports = new Bun.Transpiler({ loader: "js" }).scanImports(code).map((i) => i.path);
  expect(imports).toContain("react");
  expect(imports).toContain("react-dom/client");
  expect(imports).toContain("@niwa-labs/niwa/ui-kit");
  expect(imports).toContain("react/jsx-runtime");
  // Relative helper `./schema-utils.ts` is bundled inline.
  expect(code).not.toContain("./schema-utils");
  expect(code).toContain("workflow.list");
  expect(code).toContain("workflow.start");
  expect(code).toContain("workflow.inspect");
  expect(code).toContain("openRun");
});

test("Level 2 pr-review passes strict workflow.check, registers flow.<wf-id>, executes end-to-end, and preserves KV state on rollback", async () => {
  const home = await tempHome();
  const clock = testClock(1_700_000_000_000);
  const host = createNiwa({ home: home.path, clock });
  host.use(
    kv(),
    mockForgePlugin(),
    apps(),
    workflow({
      agentAction: mockAgentAction,
      userScriptPolicy: "strict",
    }),
  );
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  const dir = join(EXAMPLES_DIR, "pr-review");
  const reviewScript = join(dir, "workflows", "review.ts");

  // Strict static & type check via `workflow.check`.
  const checked = await host.call(workflowCheck, { file: reviewScript, includeSchemas: true });
  expect(checked.errors ?? []).toEqual([]);
  expect(checked.ok).toBe(true);
  expect(checked.description).toBe("Review a pull request and return a structured verdict");
  expect(checked.phases?.map((p) => p.title)).toEqual(["Inspect", "Review"]);

  // Publish Level 2 app -> checks & registers `workflows/review.ts`.
  const v1 = await host.call(appPublish, { id: "pr-review", dir });
  expect(v1.title).toBe("PR Review");
  expect(v1.entry).toBe("index.html");
  expect(Object.keys(v1.workflows)).toEqual(["review"]);
  const wfId = v1.workflows["review"]!;
  expect(wfId).toMatch(/^wf-[0-9a-f]{6,8}$/);

  // Execute the registered workflow directly via `flow.<wf-id>` (agent tool contract).
  const result = (await host.call(actionName(`flow.${wfId}`), {
    repo: { host: "gitlab.example.com", path: "acme/niwa" },
    number: 42,
    focus: "concurrency",
  })) as {
    verdict: string;
    summary: string;
    highlights: string[];
    title: string;
    checks: string;
    reviewedAt: number;
  };
  expect(result).toMatchObject({
    verdict: "approve",
    title: "Fix token refresh race",
    checks: "green",
    reviewedAt: clock.now(),
  });
  expect(result.highlights).toHaveLength(2);

  // Persist app state in `app:pr-review`, publish a v2, then rollback to v1 -> KV state survives untouched.
  await host.call(kvSet, {
    namespace: appKvNamespace("pr-review"),
    key: "reviews",
    value: { "gitlab.example.com/acme/niwa#42": { verdict: result.verdict, note: "Ready to merge" } },
  });

  const v2 = await host.call(appPublish, {
    id: "pr-review",
    html: "<!doctype html><title>PR Review Maintenance</title><p>updating</p>",
  });
  expect(v2.version).not.toBe(v1.version);

  const rolledBack = await host.call(appActivate, { id: "pr-review", version: v1.version });
  expect(rolledBack.changed).toBe(true);
  expect(rolledBack.version).toBe(v1.version);

  const restoredDetail = await host.call(appGet, { id: "pr-review" });
  expect(restoredDetail.workflows).toEqual({ review: wfId });

  const kvEntry = await host.call(kvGet, {
    namespace: appKvNamespace("pr-review"),
    key: "reviews",
    detail: "full",
  });
  expect(kvEntry.entry?.value).toEqual({
    "gitlab.example.com/acme/niwa#42": { verdict: "approve", note: "Ready to merge" },
  });
});
