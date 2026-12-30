import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertRuntimeUnchanged, checks, impact, localPaths } from "./impact.ts";
import { parseDeployment, targets } from "./deploy-local.ts";

test("desktop assets and Swift changes never request a server deployment", () => {
  const icon = impact(["scripts/desktop-icon.swift", "apps/desktop/Info.plist", "docs/design/hub.md"]);
  expect(icon).toEqual({ server: "none", desktop: true, suites: ["assets"] });
  expect(checks(icon.suites).at(-1)).toContain("check-assets");
  const code = impact(["apps/desktop/Sources/LumioCapture/main.swift", "scripts/desktop-icon.swift", "scripts/desktop.ts"]);
  expect(code).toEqual({ server: "none", desktop: true, suites: ["desktop"] });
  expect(checks(code.suites).at(-1)).toContain("desktop:check");
  expect(impact(["apps/web/src/icons.ts"])).toEqual({ server: "hub", desktop: true, suites: ["assets", "resources"] });
});

test("server changes, shared dependencies and test-only changes have separate release boundaries", () => {
  for (const path of ["apps/hub/src/routes.ts", "apps/web/src/client/i18n.ts"]) {
    expect(impact([path])).toMatchObject({ server: "hub", desktop: false });
  }
  expect(impact(["apps/runtime/src/entry.ts", "apps/hub/src/foo.ts"]).server).toBe("joint");
  for (const path of ["packages/schema/src/index.ts", "bun.lock", "new-build-input"]) {
    const plan = impact([path, "apps/hub/src/routes.ts", "apps/desktop/Info.plist"]);
    expect(plan).toMatchObject({ server: "joint", desktop: true });
    expect(checks(plan.suites)).toContainEqual(["bun", "run", "check"]);
  }
  expect(impact(["AGENTS.md", "docs/DESIGN.md", "apps/hub/test/routes.test.ts",
    "apps/desktop/Tests/a.swift", "scripts/deploy-mio.sh", "apps/chrome-ext/src/main.ts",
    "packages/schema/test/a.test.ts"])).toMatchObject({ server: "none", desktop: false });
});

test("explicit targets preserve previous full deploy flags and reject conflicting or unpinned choices", () => {
  for (const args of [["--changed"], ["--hub-only", "--desktop-only"], ["--desktop-only", "--mio"],
    ["--expected-main=123"], ["--desktop", "--changed"], ["--desktop-onyl"]]) {
    expect(() => parseDeployment(args)).toThrow("Usage");
  }
  for (const [args, server, desktop] of [
    [[], "joint", false], [["--mio", "--desktop"], "joint", true],
    [["--desktop-only"], "none", true], [["--hub-only", "--mio"], "hub", false],
  ] as const) expect(targets(parseDeployment([...args]).mode, "")).toEqual({ server, desktop });
});

test("Git scope includes staged, unstaged and new paths, handles renames and refuses skipped Runtime changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "lumio-impact-"));
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir });
    if (!run.success) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  try {
    git("init", "-b", "main");
    for (const name of ["runtime", "hub", "desktop"]) mkdirSync(join(dir, "apps", name), { recursive: true });
    const add = (name: string, data: string) => writeFileSync(join(dir, name), data);
    const commit = () => { git("add", "."); git("commit", "-m", "fixture"); return git("rev-parse", "HEAD"); };
    add("apps/runtime/file.ts", "old");
    add("apps/hub/file.ts", "old");
    const base = commit(), installed = "0.2.2-dev.mio." + base.slice(0, 7);
    git("update-ref", "refs/remotes/origin/main", base);
    add("apps/desktop/Info.plist", "new");
    const mac = commit();
    expect(targets("--changed", mac, dir)).toEqual({ server: "none", desktop: true });
    add("apps/hub/file.ts", "hub");
    const hub = commit();
    expect(targets("--changed", hub, dir)).toEqual({ server: "hub", desktop: false });
    assertRuntimeUnchanged(installed, hub, dir);
    renameSync(join(dir, "apps/runtime/file.ts"), join(dir, "apps/hub/renamed.ts"));
    git("add", "-A");
    add("apps/hub/file.ts", "unstaged");
    add("new\nfile", "untracked");
    expect(localPaths(dir).sort()).toEqual(["apps/desktop/Info.plist", "apps/hub/file.ts",
      "apps/hub/renamed.ts", "apps/runtime/file.ts", "new\nfile"]);
    const change = commit();
    expect(targets("--changed", change, dir).server).toBe("joint");
    add("apps/hub/file.ts", "later");
    const later = commit();
    expect(targets("--changed", later, dir).server).toBe("hub");
    expect(() => assertRuntimeUnchanged(installed, later, dir)).toThrow("Runtime inputs changed");
    expect(() => assertRuntimeUnchanged("0.2.2", later, dir)).toThrow("Unknown Runtime");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
