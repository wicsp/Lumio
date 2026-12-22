import { test, expect } from "bun:test";
import { join } from "node:path";
import { mkdtemp, writeFile, rm, symlink, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DeviceFileQuery, DeviceFileReply, FileRoots, FileHeartbeat } from "@lumio/schema";
import { FileSource } from "../src/file-index.ts";

test("registered read-only files: dedup, unicode lookup, move, edit, expiry and revocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "device-files-"));
  const dir = join(root, "files");
  try {
    const path = join(dir, "source.md"),
      next = join(dir, "renamed.typ");
    await Bun.write(path, "蓝色曲线 and results");
    await Bun.write(join(dir, "duplicate.txt"), "蓝色曲线 and results");
    await writeFile(join(root, "no.txt"), "not for this search");
    await symlink(join(root, "no.txt"), join(dir, "link.txt"));
    await writeFile(join(dir, ".env"), "secrets");
    const files = new FileSource(root);
    const owner = "act_00000000000000000000000001";
    const config = FileRoots.parse({ owner, roots: [{ path: dir, label: "开题" }] });
    await files.index.scan(config);
    const inventory = files.index.report!;
    expect(inventory.files).toBe(2);
    expect(inventory.duplicateFiles).toBe(1);
    expect(inventory.duplicateBytes).toBe(Buffer.byteLength("蓝色曲线 and results"));
    const search = DeviceFileQuery.parse({
      owner,
      revision: inventory.revision,
      id: crypto.randomUUID(),
      expires: new Date(Date.now() + 30000).toISOString(),
      operation: { op: "search", query: "蓝色" },
    });
    const result = DeviceFileReply.parse(await files.index.answer(search));
    expect(result.hits).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain(root);
    const item = result.hits.find((h) => h.name === "source.md")!;
    const read = DeviceFileQuery.parse({
      ...search,
      operation: { op: "read", key: item.key, revision: item.revision },
    });
    expect((await files.index.answer({ ...read, owner: owner.replace(/1$/, "2") })).state).toBe("unavailable");
    expect((await files.index.answer({ ...read, expires: new Date(0).toISOString() })).state).toBe("unavailable");
    await rename(path, next);
    await files.index.scan(config);
    expect((await files.index.answer(read)).hits[0]?.text).toContain("蓝色");
    await writeFile(next, "change");
    expect((await files.index.answer(read)).state).toBe("changed");
    await Bun.write(join(root, "file-sources.json"), "{}");
    expect(FileHeartbeat.parse(await files.heartbeat()).inventory).toBeNull();
    expect((await files.index.answer(read)).state).toBe("unavailable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
