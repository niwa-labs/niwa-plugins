import { describe, expect, test } from "bun:test";
import path from "node:path";

import { analyzeShellCommand } from "../src/parser/index.ts";

const WORKTREE = "/work/project";
const HOME = "/Users/tester";

describe("analyzeShellCommand parser core", () => {
  test("Fix 1: strips env flags (-u, --unset=, -i, -C, K=V) to reveal underlying executable", () => {
    const res1 = analyzeShellCommand(
      "env -u NIWA_ID bun test ./packages/sessions >/tmp/out.log 2>&1",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(res1.unparseable).toBe(false);
    expect(res1.segments).toHaveLength(1);
    const seg1 = res1.segments[0]!;
    expect(seg1.executable).toBe("bun");
    expect(seg1.args).toEqual(["test", "./packages/sessions"]);
    expect(seg1.flags.envUnsets).toEqual(["NIWA_ID"]);
    expect(seg1.writeTargets.map((t) => t.resolved)).toEqual(["/tmp/out.log"]);

    const res2 = analyzeShellCommand(
      "env -i --unset=FOO --unset BAR NODE_ENV=test -C sub git status",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(res2.unparseable).toBe(false);
    const seg2 = res2.segments[0]!;
    expect(seg2.executable).toBe("git");
    expect(seg2.args).toEqual(["status"]);
    expect(seg2.flags.envUnsets).toEqual(["FOO", "BAR"]);
    expect(seg2.flags.envAssignments).toEqual(["NODE_ENV=test"]);
    expect(seg2.effectiveCwd).toBe(path.resolve(WORKTREE, "sub"));

    // Bare `env` with no trailing command stays as `env` (never stripped).
    const resBare = analyzeShellCommand("env", { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME });
    expect(resBare.segments[0]?.executable).toBe("env");

    // Complex `env -S` stays unstripped conservatively.
    const resSplit = analyzeShellCommand("env -S 'FOO=1 rm -rf /'", { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME });
    expect(resSplit.segments[0]?.executable).toBe("env");
  });

  test("Fix 2: unwraps balanced subshells without trailing `)` corruption and isolates subshell cwd", () => {
    const res = analyzeShellCommand(
      "(cd packages/gate && bun test) && git status",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(res.unparseable).toBe(false);
    expect(res.segments).toHaveLength(3);

    expect(res.segments[0]!.executable).toBe("cd");
    expect(res.segments[0]!.effectiveCwd).toBe(path.resolve(WORKTREE, "packages/gate"));
    expect(res.segments[0]!.flags.inSubshell).toBe(true);

    expect(res.segments[1]!.executable).toBe("bun");
    expect(res.segments[1]!.args).toEqual(["test"]); // No `test)` bug!
    expect(res.segments[1]!.effectiveCwd).toBe(path.resolve(WORKTREE, "packages/gate"));
    expect(res.segments[1]!.flags.inSubshell).toBe(true);

    // Outer cwd is restored after `)`!
    expect(res.segments[2]!.executable).toBe("git");
    expect(res.segments[2]!.args).toEqual(["status"]);
    expect(res.segments[2]!.effectiveCwd).toBe(WORKTREE);
    expect(res.segments[2]!.flags.inSubshell).toBe(false);
  });

  test("Fix 2: handles subshell trailing redirects, pipes, nested subshells, and heredocs inside subshells", () => {
    const resPipe = analyzeShellCommand(
      "/bin/zsh -lc 'set -o pipefail; cd niwa && (bun test ./packages/cockpit/) 2>&1 | tail -22'",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(resPipe.unparseable).toBe(false);
    expect(resPipe.unwrappedShell).toBe("/bin/zsh");
    expect(resPipe.segments.map((s) => s.executable)).toEqual(["set", "cd", "bun", "tail"]);
    expect(resPipe.segments[2]!.args).toEqual(["test", "./packages/cockpit/"]);
    expect(resPipe.segments[2]!.effectiveCwd).toBe(path.resolve(WORKTREE, "niwa"));

    const resNested = analyzeShellCommand(
      "(cd a && (cd b && pwd) && pwd) && pwd",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(resNested.unparseable).toBe(false);
    const pwds = resNested.segments.filter((s) => s.executable === "pwd");
    expect(pwds.map((s) => s.effectiveCwd)).toEqual([
      path.resolve(WORKTREE, "a/b"),
      path.resolve(WORKTREE, "a"),
      WORKTREE,
    ]);

    // Heredoc containing parens inside a subshell (real pattern from Playwright scripts).
    const resHeredocSubshell = analyzeShellCommand(
      "set -o pipefail; cd . && (bun - <<'BUN'\nconst fn = (x) => (x + 1);\nconsole.log(fn(2));\nBUN\n) 2>&1 | tee /tmp/out.log | tail -14",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(resHeredocSubshell.unparseable).toBe(false);
    expect(resHeredocSubshell.segments.map((s) => s.executable)).toEqual(["set", "cd", "bun", "tee", "tail"]);
    expect(resHeredocSubshell.segments[3]!.writeTargets.map((t) => t.resolved)).toEqual(["/tmp/out.log"]);

    // Trailing write redirect on subshell resolves against outer cwd.
    const resSubRedirect = analyzeShellCommand(
      "(cd sub && echo hi) > out.txt",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(resSubRedirect.unparseable).toBe(false);
    expect(resSubRedirect.segments[1]!.writeTargets.map((t) => t.resolved)).toEqual([
      path.resolve(WORKTREE, "out.txt"),
    ]);

    // Unbalanced parens fail closed as unparseable.
    const unbalancedOpen = analyzeShellCommand("(cd foo && bun test", { cwd: WORKTREE });
    expect(unbalancedOpen.unparseable).toBe(true);
    const unbalancedClose = analyzeShellCommand("bun test)", { cwd: WORKTREE });
    expect(unbalancedClose.unparseable).toBe(true);
  });

  test("Fix 3: tracks sequential cd, pushd/popd, and git -C effective working directories", () => {
    const resChain = analyzeShellCommand(
      "cd packages/gate && git status && cd ../other && bun test",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(resChain.unparseable).toBe(false);
    expect(resChain.segments[1]!.effectiveCwd).toBe(path.resolve(WORKTREE, "packages/gate"));
    expect(resChain.segments[3]!.effectiveCwd).toBe(path.resolve(WORKTREE, "packages/other"));

    const resAbs = analyzeShellCommand(
      "cd /other/repo && git status && cd - && pwd",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(resAbs.segments[1]!.effectiveCwd).toBe("/other/repo");
    expect(resAbs.segments[3]!.effectiveCwd).toBe(WORKTREE);

    const resGitC = analyzeShellCommand(
      "git -C /external/repo status && git -C a -C b diff && pwd",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(resGitC.segments[0]!.effectiveCwd).toBe("/external/repo");
    expect(resGitC.segments[1]!.effectiveCwd).toBe(path.resolve(WORKTREE, "a/b"));
    expect(resGitC.segments[2]!.effectiveCwd).toBe(WORKTREE);

    // `cd` inside a pipeline does not mutate outer cwd.
    const resPipeCd = analyzeShellCommand("cd /etc | cat; pwd", { cwd: WORKTREE });
    expect(resPipeCd.segments[2]!.effectiveCwd).toBe(WORKTREE);

    // Dynamic `cd $DIR` marks subsequent cwd as uncertain.
    const resDynamicCd = analyzeShellCommand("cd $TARGET && bun test", { cwd: WORKTREE });
    expect(resDynamicCd.segments[1]!.cwdUncertain).toBe(true);
  });

  test("Fix 4: distinguishes safe git author -c configs from dangerous -c configs and extracts all redirects", () => {
    const safeGit = analyzeShellCommand(
      'git -c user.name="Niwa Mori" -c user.email="mori@niwa.sh" commit -m "Add gate"',
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(safeGit.unparseable).toBe(false);
    expect(safeGit.segments[0]!.flags.gitSafeConfigs).toEqual([
      "user.name=Niwa Mori",
      "user.email=mori@niwa.sh",
    ]);
    expect(safeGit.segments[0]!.flags.gitDangerousConfigs).toEqual([]);
    expect(safeGit.segments[0]!.flags.gitUnsafeConfigs).toEqual([]);

    const dangerousGit = analyzeShellCommand(
      'git -c core.sshCommand="sh -c evil" -c core.fsmonitor=/tmp/x -c alias.st="!rm -rf /" status',
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(dangerousGit.segments[0]!.flags.gitDangerousConfigs).toHaveLength(3);

    const redirects = analyzeShellCommand(
      "cd sub && echo a > f1.txt 2>> err.log && ls 1> out.txt 2>/dev/null && echo b &> both.log | tee -a t1.log /dev/null",
      { cwd: WORKTREE, worktreeRoot: WORKTREE, homeDir: HOME },
    );
    expect(redirects.unparseable).toBe(false);
    const allWrites = redirects.segments.flatMap((s) => s.writeTargets.map((t) => t.resolved));
    expect(allWrites).toEqual([
      path.resolve(WORKTREE, "sub/f1.txt"),
      path.resolve(WORKTREE, "sub/err.log"),
      path.resolve(WORKTREE, "sub/out.txt"),
      path.resolve(WORKTREE, "sub/both.log"),
      path.resolve(WORKTREE, "sub/t1.log"),
    ]);
    // `/dev/null` is excluded from writeTargets.
    expect(allWrites).not.toContain("/dev/null");

    // Dynamic redirect target flags `hasDynamicWriteTarget`.
    const dynRedir = analyzeShellCommand("echo hi > $OUTFILE", { cwd: WORKTREE });
    expect(dynRedir.segments[0]!.flags.hasDynamicWriteTarget).toBe(true);
  });

  test("marks unclosed quotes and dynamic outer shell wrappers as unparseable", () => {
    expect(analyzeShellCommand("echo 'unterminated", { cwd: WORKTREE }).unparseable).toBe(true);
    expect(analyzeShellCommand('bash -c "$DYNAMIC_CMD"', { cwd: WORKTREE }).unparseable).toBe(true);
  });
});
