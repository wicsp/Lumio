import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install } from "./desktop.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lumio-install-"));
  const applications = join(root, "Applications"), app = join(root, "candidate.app");
  const target = join(applications, "Lumio.app"), legacy = join(applications, "Lumio Capture.app");
  const active = new Set<string>();
  function put(path: string, value: string) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "id"), value);
  }
  const read = (path: string) => readFileSync(join(path, "id"), "utf8");
  put(app, "new");
  put(legacy, "capture");
  active.add(legacy);
  const lifecycle = {
    copy: (from: string, to: string) => cpSync(from, to, { recursive: true }),
    verify(path: string) { if (read(path) === "unrelated") throw new Error("wrong application"); },
    running: (path: string) => active.has(path),
    async stop(path: string) { active.delete(path); },
    async start(path: string) { active.add(path); },
  };
  return { target, legacy, applications, put, read, active, lifecycle, run: () => install(app, applications, lifecycle),
    [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

test("Mac upgrade retires Capture only after Lumio starts and supports repeated installs", async () => {
  using f = fixture();
  const start = f.lifecycle.start;
  f.lifecycle.start = async path => {
    expect(f.active.size).toBe(0);
    expect(f.read(f.legacy)).toBe("capture");
    await start(path);
  };
  await f.run();
  f.lifecycle.start = start;
  await f.run();
  expect(readdirSync(f.applications)).toEqual(["Lumio.app"]);
  expect([...f.active]).toEqual([f.target]);
  expect(f.read(f.target)).toBe("new");
});

test("failed migration restores existing apps and restarts only the running one", async () => {
  using f = fixture();
  f.put(f.target, "previous");
  const start = f.lifecycle.start;
  f.lifecycle.start = async path => {
    await start(path);
    if (path === f.target) throw new Error("launch failed");
  };
  await expect(f.run()).rejects.toThrow("launch failed");
  expect([...f.active]).toEqual([f.legacy]);
  expect(f.read(f.target)).toBe("previous");
  expect(f.read(f.legacy)).toBe("capture");
});

test("Mac upgrade refuses a different app or symlink before stopping Capture", async () => {
  using f = fixture();
  symlinkSync(f.legacy, f.target);
  await expect(f.run()).rejects.toThrow("Unexpected application path");
  rmSync(f.target);
  f.put(f.target, "unrelated");
  await expect(f.run()).rejects.toThrow("wrong application");
  expect(f.active.has(f.legacy)).toBeTrue();
  expect(existsSync(f.legacy)).toBeTrue();
  expect(f.read(f.target)).toBe("unrelated");
});
