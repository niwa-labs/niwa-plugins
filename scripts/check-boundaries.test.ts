import { describe, expect, test } from "bun:test";
import { checkGraph, checkPackages, GRAPH, type PackageInput } from "./check-boundaries.ts";

function pkg(
  name: string,
  source: string,
  options: { deps?: Record<string, string>; file?: string; exports?: Record<string, string> } = {},
): PackageInput {
  const dir = `packages/${name.replace(/^@niwa-labs\//, "")}`;
  const entries = GRAPH[name]?.entries ?? ["."];
  const exportsMap: Record<string, string> = {
    ...Object.fromEntries(entries.map((e) => [e, e === "." ? "./src/index.ts" : `./src/${e.slice(2)}.ts`])),
    ...options.exports,
  };
  const files = Object.values(exportsMap).map((target) => ({ path: `${dir}/${target.slice(2)}`, source: "export {};" }));
  files.push({ path: `${dir}/${options.file ?? "src/main.ts"}`, source });
  return { dir, manifest: { name, exports: exportsMap, dependencies: options.deps ?? {} }, files };
}

function rules(packages: PackageInput[]): string[] {
  return checkPackages(packages).map((v) => v.rule);
}

describe("check-boundaries", () => {
  test("the graph data obeys its own zone rules", () => {
    expect(checkGraph()).toEqual([]);
  });

  test("the script package offers its api entry", () => {
    expect(GRAPH["@niwa-labs/script"]?.entries).toEqual([".", "./api"]);
  });

  test("the client package offers its lite entry for cli and niwa", () => {
    expect(GRAPH["@niwa-labs/client"]?.entries).toEqual([".", "./lite"]);
    const client = pkg("@niwa-labs/client", "export {};");
    const cli = pkg("@niwa-labs/cli", `import { connectLite } from "@niwa-labs/client/lite";`, {
      deps: { "@niwa-labs/client": "workspace:*" },
    });
    const niwa = pkg("@niwa-labs/niwa", `import { connectLite } from "@niwa-labs/client/lite";`, {
      deps: { "@niwa-labs/client": "workspace:*" },
    });
    expect(rules([client, cli, niwa])).toEqual([]);
  });

  test("accepts an import through a declared, exported entry", () => {
    const sessions = pkg("@niwa-labs/sessions", `import type { X } from "@niwa-labs/history/records";`, {
      deps: { "@niwa-labs/history": "workspace:*" },
    });
    const history = pkg("@niwa-labs/history", "export {};");
    expect(rules([sessions, history])).toEqual([]);
  });

  test("rejects a deep import of another package's internal file", () => {
    const flow = pkg("@niwa-labs/flow", `import { x } from "@niwa-labs/script/src/types.ts";`, {
      deps: { "@niwa-labs/script": "*" },
    });
    expect(rules([flow])).toEqual(["internal-file"]);
  });

  test("rejects a relative import that leaves the package", () => {
    const flow = pkg("@niwa-labs/flow", `import { x } from "../../script/src/index.ts";`);
    expect(rules([flow])).toEqual(["internal-file"]);
  });

  test("rejects a lower zone importing an upper one", () => {
    const sandbox = pkg("@niwa-labs/sandbox", `import type { Host } from "@niwa-labs/host";`, { deps: { "@niwa-labs/host": "*" } });
    expect(rules([sandbox])).toContain("zone");
  });

  test("lets zone I reach only the contracts entry of core", () => {
    const ok = pkg("@niwa-labs/harness", `import type { Json } from "@niwa-labs/core";`, { deps: { "@niwa-labs/core": "*" } });
    expect(rules([ok])).toEqual([]);
    const signalOk = pkg("@niwa-labs/signal", `import { holds } from "@niwa-labs/core";`, { deps: { "@niwa-labs/core": "*" } });
    expect(rules([signalOk])).toEqual([]);
    const signalJournal = pkg("@niwa-labs/signal", `import type { Db } from "@niwa-labs/core/journal";`, {
      deps: { "@niwa-labs/core": "*" },
    });
    expect(rules([signalJournal])).toEqual(["zone", "graph"]);
    const journal = pkg("@niwa-labs/harness", `import type { Db } from "@niwa-labs/core/journal";`, {
      deps: { "@niwa-labs/core": "*" },
    });
    expect(rules([journal])).toEqual(["zone", "graph"]);
  });

  test("rejects importing a leaf", () => {
    const agent = pkg("@niwa-labs/agent", `import "@niwa-labs/cli";`, { deps: { "@niwa-labs/cli": "*" } });
    expect(rules([agent])).toContain("zone");
  });

  test("rejects a plugin importing another plugin outside /records", () => {
    const messages = pkg("@niwa-labs/messages", `import { start } from "@niwa-labs/sessions";`, {
      deps: { "@niwa-labs/sessions": "*" },
    });
    expect(rules([messages])).toEqual(["plugin-entry"]);
    const viaFlow = pkg("@niwa-labs/history", `import { x } from "@niwa-labs/proc/flow";`, { deps: { "@niwa-labs/proc": "*" } });
    expect(rules([viaFlow])).toContain("plugin-entry");
  });

  test("lets sessions import the root entry of history, and no other plugin may", () => {
    const sessions = pkg("@niwa-labs/sessions", `import { readTranscript } from "@niwa-labs/history";`, {
      deps: { "@niwa-labs/history": "workspace:*" },
    });
    const history = pkg("@niwa-labs/history", "export {};");
    expect(rules([sessions, history])).toEqual([]);
    const agent = pkg("@niwa-labs/agent", `import { readTranscript } from "@niwa-labs/history";`, {
      deps: { "@niwa-labs/history": "workspace:*" },
    });
    expect(rules([agent, history])).toEqual(["plugin-entry"]);
  });

  test("lets testing build plugins on the plugin package", () => {
    const testing = pkg("@niwa-labs/testing", `import { plugin } from "@niwa-labs/plugin";`, {
      deps: { "@niwa-labs/plugin": "workspace:*" },
    });
    expect(rules([testing, pkg("@niwa-labs/plugin", "export {};")])).toEqual([]);
  });

  test("allows /flow of a plugin from scripts", () => {
    const flowCode = pkg("@niwa-labs/flow-code", `import { runCheck } from "@niwa-labs/proc/flow";`, {
      deps: { "@niwa-labs/proc": "*" },
    });
    expect(rules([flowCode])).toEqual([]);
  });

  test("lets a composition import plugin factories directly", () => {
    const rin = pkg("@niwa-labs/niwa-rin", `import { memory } from "@niwa-labs/niwa-memory";`, {
      deps: { "@niwa-labs/niwa-memory": "^0.6.0" },
    });
    expect(rules([rin])).toEqual([]);
  });

  test("lets pstack's scripts use the flow libraries and start a session through the records of sessions only", () => {
    const deps = { "@niwa-labs/niwa": "^0.10.0", "@niwa-labs/niwa-forge": "^0.6.0" };
    const source = [
      `import { revise } from "@niwa-labs/niwa/flow";`,
      `import { evalSuite } from "@niwa-labs/niwa/flow-eval";`,
      `import { makeWorktree } from "@niwa-labs/niwa/flow-code";`,
      `import { land } from "@niwa-labs/niwa-forge/flow";`,
      `import { sessionStart } from "@niwa-labs/niwa/sessions/records";`,
    ].join("\n");
    expect(rules([pkg("@niwa-labs/niwa-pstack", source, { deps })])).toEqual([]);
    const root = pkg("@niwa-labs/niwa-pstack", `import { sessions } from "@niwa-labs/niwa/sessions";`, { deps });
    expect(rules([root])).toEqual(["graph"]);
  });

  test("lets rin read base records, arm a timer and offer a cockpit page", () => {
    const deps = { "@niwa-labs/niwa": "^0.10.0" };
    const source = [
      `import { MessageSent } from "@niwa-labs/niwa/messages/records";`,
      `import { RunFinished } from "@niwa-labs/niwa/workflow/records";`,
      `import { daily } from "@niwa-labs/niwa/timer";`,
    ].join("\n");
    const ui = { "./ui": "./src/ui/index.tsx" };
    const rin = pkg("@niwa-labs/niwa-rin", source, { deps, exports: ui });
    rin.files.push({ path: "packages/niwa-rin/src/ui/page.tsx", source: `import { useNiwa } from "@niwa-labs/niwa/ui";` });
    expect(rules([rin])).toEqual([]);
    const root = pkg("@niwa-labs/niwa-rin", `import { messages } from "@niwa-labs/niwa/messages";`, { deps });
    expect(rules([root])).toEqual(["graph"]);
  });

  test("lets tasks read message records but not the messages plugin itself", () => {
    const deps = { "@niwa-labs/messages": "workspace:*" };
    const ok = pkg("@niwa-labs/tasks", `import type { Message } from "@niwa-labs/messages/records";`, { deps });
    expect(rules([ok, pkg("@niwa-labs/messages", "export {};")])).toEqual([]);
    const root = pkg("@niwa-labs/tasks", `import { messages } from "@niwa-labs/messages";`, { deps });
    expect(rules([root, pkg("@niwa-labs/messages", "export {};")])).toEqual(["plugin-entry"]);
  });

  test("lets extra plugins read base records only", () => {
    const deps = { "@niwa-labs/niwa": "^0.10.0" };
    const ok = pkg("@niwa-labs/niwa-memory", `import type { Mailbox } from "@niwa-labs/niwa/agent/records";`, { deps });
    expect(rules([ok])).toEqual([]);
    const root = pkg("@niwa-labs/niwa-memory", `import { agent } from "@niwa-labs/niwa/agent";`, { deps });
    expect(rules([root])).toEqual(["graph", "plugin-entry"]);
    const tasks = pkg("@niwa-labs/niwa-memory", `import type { Task } from "@niwa-labs/niwa/tasks/records";`, { deps });
    expect(rules([tasks])).toContain("graph");
  });

  test("lets memory read delegate's records and commitments arm timer's, and nothing more of either", () => {
    const memory = pkg("@niwa-labs/niwa-memory", `import type { ContextRequest } from "@niwa-labs/niwa-delegate/records";`, {
      deps: { "@niwa-labs/niwa-delegate": "*" },
    });
    expect(rules([memory])).toEqual([]);
    const commitments = pkg("@niwa-labs/niwa-commitments", `import { TimerFired } from "@niwa-labs/niwa/timer/records";`, {
      deps: { "@niwa-labs/niwa": "^0.10.0" },
    });
    expect(rules([commitments])).toEqual([]);
    const root = pkg("@niwa-labs/niwa-memory", `import { delegate } from "@niwa-labs/niwa-delegate";`, {
      deps: { "@niwa-labs/niwa-delegate": "*" },
    });
    expect(rules([root])).toEqual(["graph", "plugin-entry"]);
  });

  test("lets workflow carry the script libraries and the builders scripts import by name", () => {
    const deps = {
      "@niwa-labs/flow": "workspace:*",
      "@niwa-labs/flow-code": "workspace:*",
      "@niwa-labs/flow-eval": "workspace:*",
      "@niwa-labs/tasks": "workspace:*",
      "@niwa-labs/history": "workspace:*",
    };
    const workflow = pkg("@niwa-labs/workflow", "export {};", { deps });
    const libraries = ["flow", "flow-code", "flow-eval", "tasks", "history"].map((name) => pkg(`@niwa-labs/${name}`, "export {};"));
    expect(rules([workflow, ...libraries])).toEqual([]);
  });

  test("lets harness kinds use core and sandbox", () => {
    const deps = { "@niwa-labs/core": "*", "@niwa-labs/sandbox": "*", "@niwa-labs/harness": "*" };
    const kind = pkg(
      "@niwa-labs/harness-pi",
      `import type { Timestamp } from "@niwa-labs/core";\nimport { spawnAgent } from "@niwa-labs/sandbox";`,
      { deps },
    );
    expect(rules([kind])).toEqual([]);
  });

  test("keeps the web surface off the host", () => {
    const web = pkg("@niwa-labs/web", `import { createNiwa } from "@niwa-labs/host";`, { deps: { "@niwa-labs/host": "*" } });
    expect(rules([web])).toContain("graph");
  });

  test("rejects an import of a package missing from package.json", () => {
    const flow = pkg("@niwa-labs/flow", `import type { FlowRuntime } from "@niwa-labs/script";`);
    expect(rules([flow])).toEqual(["undeclared"]);
  });

  test("catches type-only and re-export imports", () => {
    const flow = pkg("@niwa-labs/flow", `export type { A } from "@niwa-labs/script";`);
    expect(rules([flow])).toEqual(["undeclared"]);
  });

  test("rejects a package that is not in the graph", () => {
    expect(rules([pkg("@niwa-labs/unknown", "export {};")])).toEqual(["unknown-package"]);
  });

  test("rejects a manifest dependency outside the graph", () => {
    const flow = pkg("@niwa-labs/flow", "export {};", { deps: { "@niwa-labs/host": "*" } });
    expect(rules([flow])).toEqual(["manifest-dependency"]);
  });

  describe("cockpit modules", () => {
    const COCKPIT_DEPS = { "@niwa-labs/ui": "workspace:*", "@niwa-labs/ui-kit": "workspace:*" };
    const cockpit = { "./ui": "./src/ui.tsx" };
    const LIBS = [pkg("@niwa-labs/ui", "export {};"), pkg("@niwa-labs/ui-kit", "export {};")];

    test("lets a plugin export a cockpit module built on the SDK, the kit and React", () => {
      const module = pkg(
        "@niwa-labs/requests",
        `import { defineScreen } from "@niwa-labs/ui";
import { Button } from "@niwa-labs/ui-kit";
import { useState } from "react";`,
        { deps: COCKPIT_DEPS, exports: cockpit, file: "src/ui.tsx" },
      );
      expect(rules([module, ...LIBS])).toEqual([]);
    });

    test("lets a cockpit module keep its files in a folder", () => {
      const module = pkg("@niwa-labs/requests", `import { defineScreen } from "@niwa-labs/ui";`, {
        deps: COCKPIT_DEPS,
        exports: { "./ui": "./src/ui/index.tsx" },
        file: "src/ui/page.tsx",
      });
      expect(rules([module, ...LIBS])).toEqual([]);
    });

    test("does not require a plugin to export a cockpit module", () => {
      expect(rules([pkg("@niwa-labs/requests", "export {};")])).toEqual([]);
    });

    test("rejects a package that is not a plugin exporting a cockpit module", () => {
      const flow = pkg("@niwa-labs/flow", "export {};", { exports: cockpit });
      expect(rules([flow])).toEqual(["exports"]);
    });

    test("rejects a cockpit export that points at no file", () => {
      const requests = pkg("@niwa-labs/requests", "export {};", { exports: { "./ui": "./src/missing.tsx" } });
      requests.files = requests.files.filter((file) => !file.path.endsWith("missing.tsx"));
      expect(rules([requests])).toEqual(["exports"]);
    });

    test("rejects the SDK, the kit and React outside the cockpit module of a plugin", () => {
      for (const specifier of ["@niwa-labs/ui", "@niwa-labs/ui-kit", "react", "react-dom/client", "@tanstack/react-query"]) {
        const requests = pkg("@niwa-labs/requests", `import "${specifier}";`, { deps: COCKPIT_DEPS });
        expect(rules([requests, ...LIBS])).toEqual(["cockpit-entry"]);
      }
    });

    test("rejects host code importing the cockpit module", () => {
      const requests = pkg("@niwa-labs/requests", `import module from "./ui.tsx";`, { exports: cockpit });
      expect(rules([requests])).toEqual(["cockpit-entry"]);
      const folder = pkg("@niwa-labs/requests", `import module from "./ui";`, { exports: cockpit });
      expect(rules([folder])).toEqual(["cockpit-entry"]);
    });

    test("lets a test import the cockpit module", () => {
      const requests = pkg("@niwa-labs/requests", `import module from "../src/ui.tsx";`, {
        exports: cockpit,
        file: "test/cockpit.test.ts",
      });
      expect(rules([requests])).toEqual([]);
    });

    test("keeps a cockpit module under the plugin rules for everything else", () => {
      const requests = pkg("@niwa-labs/requests", `import { start } from "@niwa-labs/sessions";`, {
        deps: { "@niwa-labs/sessions": "workspace:*" },
        exports: cockpit,
        file: "src/cockpit.tsx",
      });
      expect(rules([requests, pkg("@niwa-labs/sessions", "export {};")])).toContain("plugin-entry");
    });

    test("offers the theme of the kit as a stylesheet entry", () => {
      expect(GRAPH["@niwa-labs/ui-kit"]?.entries).toEqual([".", "./theme.css"]);
      const web = pkg("@niwa-labs/cockpit", `import "@niwa-labs/ui-kit/theme.css";`, { deps: { "@niwa-labs/ui-kit": "workspace:*" } });
      expect(rules([web, pkg("@niwa-labs/ui-kit", "export {};")])).toEqual([]);
    });
  });

  describe("@niwa-labs/niwa-continuity boundaries", () => {
    test("registers continuity as an extra plugin in plugins repo with records-only plugin edges", () => {
      const spec = GRAPH["@niwa-labs/niwa-continuity"];
      expect(spec?.repo).toBe("plugins");
      expect(spec?.zone).toBe("built");
      expect(spec?.kind).toBe("plugin");
      expect(spec?.entries).toEqual([".", "./records"]);

      const ok = pkg(
        "@niwa-labs/niwa-continuity",
        `import { sessionList } from "@niwa-labs/niwa/sessions/records";
import { historyReadRange } from "@niwa-labs/niwa/history/records";
import { memoryPageGet } from "@niwa-labs/niwa-memory/records";
import { timerSchedule } from "@niwa-labs/niwa/timer/records";`,
        {
          deps: {
            "@niwa-labs/niwa": "^0.10.0",
            "@niwa-labs/niwa-memory": "*",
          },
        },
      );
      expect(rules([ok])).toEqual([]);
    });

    test("forbids continuity from importing rin, pstack, agent, telegram, or plugin roots", () => {
      const fromRin = pkg("@niwa-labs/niwa-continuity", `import "@niwa-labs/niwa-rin";`, {
        deps: { "@niwa-labs/niwa-rin": "*" },
      });
      expect(rules([fromRin])).toContain("zone");
      expect(rules([fromRin])).toContain("graph");

      const fromPstack = pkg("@niwa-labs/niwa-continuity", `import "@niwa-labs/niwa-pstack";`, {
        deps: { "@niwa-labs/niwa-pstack": "*" },
      });
      expect(rules([fromPstack])).toContain("zone");
      expect(rules([fromPstack])).toContain("graph");

      const fromAgent = pkg("@niwa-labs/niwa-continuity", `import "@niwa-labs/niwa/agent/records";`, {
        deps: { "@niwa-labs/niwa": "^0.10.0" },
      });
      expect(rules([fromAgent])).toContain("graph");

      const rootSession = pkg("@niwa-labs/niwa-continuity", `import { sessions } from "@niwa-labs/niwa/sessions";`, {
        deps: { "@niwa-labs/niwa": "^0.10.0" },
      });
      expect(rules([rootSession])).toContain("plugin-entry");
    });

    test("forbids core niwa packages and rin from importing continuity at compile time", () => {
      const coreSession = pkg("@niwa-labs/sessions", `import "@niwa-labs/niwa-continuity/records";`, {
        deps: { "@niwa-labs/niwa-continuity": "*" },
      });
      expect(rules([coreSession])).toContain("graph");

      const coreHistory = pkg("@niwa-labs/history", `import "@niwa-labs/niwa-continuity/records";`, {
        deps: { "@niwa-labs/niwa-continuity": "*" },
      });
      expect(rules([coreHistory])).toContain("graph");

      const rinRecords = pkg("@niwa-labs/niwa-rin", `import "@niwa-labs/niwa-continuity/records";`, {
        deps: { "@niwa-labs/niwa-continuity": "*" },
      });
      expect(rules([rinRecords])).toContain("graph");

      const rinRoot = pkg("@niwa-labs/niwa-rin", `import "@niwa-labs/niwa-continuity";`, {
        deps: { "@niwa-labs/niwa-continuity": "*" },
      });
      expect(rules([rinRoot])).toContain("graph");
    });

    test("confines @niwa-labs/niwa/ui and @niwa-labs/niwa/ui-kit to src/ui/ modules in extra plugins", () => {
      const badServer = pkg("@niwa-labs/niwa-forge", `import { useNiwa } from "@niwa-labs/niwa/ui";`, {
        deps: { "@niwa-labs/niwa": "^0.10.0" },
      });
      expect(rules([badServer])).toEqual(["cockpit-entry"]);

      const okUi = pkg("@niwa-labs/niwa-forge", `import { useNiwa } from "@niwa-labs/niwa/ui";`, {
        deps: { "@niwa-labs/niwa": "^0.10.0" },
        exports: { "./ui": "./src/ui/index.tsx" },
        file: "src/ui/index.tsx",
      });
      expect(rules([okUi])).toEqual([]);
    });
  });

  describe("surfaces, ui, adapters, and tui boundaries", () => {
    const surfacePkg = pkg("@niwa-labs/surface", "export {};");
    const uiPkg = pkg("@niwa-labs/ui", "export {};");
    const uiKitPkg = pkg("@niwa-labs/ui-kit", "export {};");
    const adaptersPkg = pkg("@niwa-labs/adapters", "export {};");

    test("lets plugins import @niwa-labs/surface/contract from server code but forbids the root engine", () => {
      const ok = pkg("@niwa-labs/requests", `import { SURFACE_SOURCE } from "@niwa-labs/surface/contract";`, {
        deps: { "@niwa-labs/surface": "workspace:*" },
      });
      expect(rules([ok, surfacePkg])).toEqual([]);

      const bad = pkg("@niwa-labs/requests", `import { surfaces } from "@niwa-labs/surface";`, {
        deps: { "@niwa-labs/surface": "workspace:*" },
      });
      expect(rules([bad, surfacePkg])).toEqual(["graph", "plugin-entry"]);
    });

    test("confines @niwa-labs/ui and React to src/ui/ modules inside plugins", () => {
      const uiFile = pkg(
        "@niwa-labs/requests",
        `import { defineScreen } from "@niwa-labs/ui";
import { useState } from "react";`,
        {
          deps: { "@niwa-labs/ui": "workspace:*" },
          exports: { "./ui": "./src/ui/index.tsx" },
          file: "src/ui/index.tsx",
        },
      );
      expect(rules([uiFile, uiPkg])).toEqual([]);

      const serverFile = pkg("@niwa-labs/requests", `import { defineScreen } from "@niwa-labs/ui";`, {
        deps: { "@niwa-labs/ui": "workspace:*" },
      });
      expect(rules([serverFile, uiPkg])).toEqual(["cockpit-entry"]);

      const crossImport = pkg("@niwa-labs/requests", `import mod from "./ui/index.tsx";`, {
        exports: { "./ui": "./src/ui/index.tsx" },
      });
      expect(rules([crossImport])).toEqual(["cockpit-entry"]);
    });

    test("lets cli, mcp, and tui import @niwa-labs/adapters and @niwa-labs/surface, and keeps tui a leaf", () => {
      const mcp = pkg("@niwa-labs/mcp", `import { GlanceDoc } from "@niwa-labs/adapters";`, {
        deps: { "@niwa-labs/adapters": "workspace:*" },
      });
      expect(rules([mcp, adaptersPkg])).toEqual([]);

      const tui = pkg("@niwa-labs/tui", `import { formatGlance } from "@niwa-labs/surface";`, {
        deps: { "@niwa-labs/surface": "workspace:*" },
      });
      expect(rules([tui, surfacePkg])).toEqual([]);

      const badTui = pkg("@niwa-labs/cli", `import { runTui } from "@niwa-labs/tui";`, {
        deps: { "@niwa-labs/tui": "workspace:*" },
      });
      expect(rules([badTui, pkg("@niwa-labs/tui", "export {};")])).toContain("zone");
      expect(uiKitPkg.manifest.name).toBe("@niwa-labs/ui-kit");
    });
  });

  describe("@niwa-labs/decision boundaries", () => {
    test("registers decision as a base plugin with records and flow entries and exposes it to workflow", () => {
      const spec = GRAPH["@niwa-labs/decision"];
      expect(spec?.repo).toBe("niwa");
      expect(spec?.zone).toBe("built");
      expect(spec?.kind).toBe("plugin");
      expect(spec?.entries).toEqual([".", "./records", "./flow"]);
      expect(GRAPH["@niwa-labs/workflow"]?.deps["@niwa-labs/decision"]).toBe("*");

      const decisionPkg = pkg("@niwa-labs/decision", "export {};");
      const wfOk = pkg("@niwa-labs/workflow", `import type { Result } from "@niwa-labs/decision/records";`, {
        deps: { "@niwa-labs/decision": "workspace:*" },
      });
      expect(rules([wfOk, decisionPkg])).toEqual([]);

      const wfRootForbidden = pkg("@niwa-labs/workflow", `import { decision } from "@niwa-labs/decision";`, {
        deps: { "@niwa-labs/decision": "workspace:*" },
      });
      expect(rules([wfRootForbidden, decisionPkg])).toEqual(["plugin-entry"]);
    });
  });
});
