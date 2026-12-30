import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
type Suite = "assets" | "desktop" | "hub" | "web" | "resources" | "runtime" | "chrome-ext" | "mobile" | "scripts" | "full";
export type Server = "none" | "hub" | "joint";

/** Union all paths, including both sides of renames. Tests never request a deployment. */
export function impact(paths: string[]) {
  let server: Server = "none";
  let desktop = false;
  const suites = new Set<Suite>();
  for (const file of paths) {
    if (/^(docs\/|\.github\/|[^/]+\.md$)/.test(file) || /^apps\/[^/]+\/README\.md$/.test(file)) continue;
    const test = /^(apps|packages)\/[^/]+\/(test|Tests)\//.test(file) || file.endsWith(".test.ts");
    if (file === "scripts/desktop-icon.swift" || file === "apps/desktop/Info.plist") {
      suites.add("assets"); desktop = true;
    } else if (/^(apps\/desktop\/|scripts\/(desktop|prepare-github-app)\b)/.test(file)) {
      suites.add("desktop"); desktop ||= !test;
    } else if (file.startsWith("apps/web/") || file.startsWith("apps/hub/")) {
      if (file === "apps/web/src/icons.ts") { suites.add("assets"); desktop = true; }
      suites.add(file.startsWith("apps/hub/") ? "hub" :
        /^apps\/web\/src\/(icons\.ts|client\/(i18n\.ts|.*\.css))$/.test(file) ? "resources" : "web");
      if (!test && server === "none") server = "hub";
    } else if (file.startsWith("apps/runtime/")) {
      suites.add("runtime");
      if (!test) server = "joint";
    } else if (file.startsWith("apps/mobile/")) suites.add("mobile");
    else if (file.startsWith("apps/chrome-ext/")) suites.add("chrome-ext");
    else if (/^scripts\/(deploy-|impact\.|build-updates\.|.*\.test\.ts$)/.test(file)) suites.add("scripts");
    else {
      suites.add("full");
      if (!test && !file.startsWith("fixtures/")) server = "joint";
      if (!test && file.startsWith("packages/schema/")) { desktop = true; suites.add("desktop"); }
    }
  }
  if (suites.has("desktop")) suites.delete("assets");
  if (suites.has("web")) suites.delete("resources");
  return { server, desktop, suites: [...suites].sort() };
}

export function checks(suites: Suite[]): string[][] {
  const commands: string[][] = [];
  if (suites.includes("full")) commands.push(["bun", "run", "check"]);
  else {
    const tests = new Set<string>();
    if (suites.some(s => ["runtime", "hub", "scripts"].includes(s))) {
      commands.push(["bun", "run", "typecheck"], ["bun", "run", "lint:deps"]);
    } else if (suites.includes("web") || suites.includes("chrome-ext")) {
      for (const project of ["web", "chrome-ext"] as const) if (suites.includes(project)) {
        commands.push(["bun", "run", "tsc", "--noEmit", "-p", "apps/" + project + (project === "web" ? "/tsconfig.client.json" : "/tsconfig.json")]);
      }
    }
    for (const suite of suites) {
      if (suite === "desktop" || suite === "assets") {
        tests.add("./scripts/desktop-install.test.ts"); tests.add("./scripts/desktop-launch.test.ts");
        if (suite === "desktop") {
          tests.add("./packages/schema/test/c1-1-glance.test.ts");
          tests.add("./scripts/prepare-github-app.test.ts");
        }
      } else if (suite === "resources") {
        tests.add("./apps/web/test/page.test.ts"); tests.add("./apps/web/test/i18n.test.ts");
      } else if (suite === "scripts") tests.add("./scripts/");
      else tests.add("./apps/" + suite + "/test/");
    }
    if (tests.size) commands.push(["bun", "test", "--timeout", "30000", ...tests]);
  }
  if (suites.includes("desktop")) commands.push(["bun", "run", "desktop:check"]);
  if (suites.includes("assets")) commands.push(["bun", "run", "scripts/desktop.ts", "check-assets"]);
  return commands;
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd });
  if (!result.success) throw new Error("Cannot verify Git change range: " + result.stderr.toString().trim());
  return result.stdout.toString().trimEnd();
}

const diff = ["diff", "--no-renames", "--name-only", "-z"];
export function committedPaths(base: string, head: string, cwd = root) {
  if (![base, head].every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) throw new Error("Use full commit IDs.");
  git(cwd, "merge-base", "--is-ancestor", base, head);
  return git(cwd, ...diff, base, head, "--").split("\0").filter(Boolean);
}

export function localPaths(cwd = root) {
  const base = git(cwd, "merge-base", "origin/main", "HEAD");
  return [...new Set([...git(cwd, ...diff, base, "--").split("\0"),
    ...git(cwd, ...diff, "--cached", base, "--").split("\0"),
    ...git(cwd, "ls-files", "--others", "--exclude-standard", "-z").split("\0")].filter(Boolean))];
}

// Never label changed Runtime code as an older build, even when an earlier deployment was skipped.
export function assertRuntimeUnchanged(version: string, head: string, cwd = root) {
  const hash = /^\d+\.\d+\.\d+-dev\.(?:mio|local)\.([a-f0-9]{7,64})$/.exec(version)?.[1];
  if (!hash) throw new Error("Unknown Runtime build. Use joint deployment.");
  const base = git(cwd, "rev-parse", "--verify", hash + "^{commit}");
  if (impact(committedPaths(base, head, cwd)).server === "joint") {
    throw new Error("Runtime inputs changed since " + version + ". Run full checks and deploy together.");
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === "--plan")) throw new Error("Usage: bun run check:changed [--plan]");
  const paths = localPaths(), plan = impact(paths), commands = checks(plan.suites);
  console.log(JSON.stringify({ paths, ...plan, commands }, null, 2));
  if (!args.length) {
    git(root, "diff", "--check", git(root, "merge-base", "origin/main", "HEAD"), "--");
    for (const cmd of commands) {
      const result = Bun.spawnSync([process.execPath, ...cmd.slice(1)], { cwd: root, stdout: "inherit", stderr: "inherit" });
      if (!result.success) process.exit(result.exitCode || 1);
    }
  }
}
