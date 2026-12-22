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

test("device PDF search uses page text and transfers bytes only on an exact content request", async () => {
  const stream = "BT /F1 14 Tf 20 100 Td (Lumio fixture) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 200 200] /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  ];
  let body = "%PDF-1.4\n",
    xref = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((s, i) => {
    xref += String(body.length).padStart(10, "0") + " 00000 n \n";
    body += i + 1 + " 0 obj\n" + s + "\nendobj\n";
  });
  const bytes = Buffer.from(
    body + xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + body.length + "\n%%EOF\n",
  );

  const root = await mkdtemp(join(tmpdir(), "device-pdf-"));
  try {
    await Bun.write(join(root, "report.pdf"), bytes);
    await Bun.write(join(root, "broken.pdf"), "not pdf");
    await Bun.write(join(root, "large.md"), "a".repeat(12000) + "tail");
    const files = new FileSource(root);
    const owner = "act_00000000000000000000000001";
    await files.index.scan(FileRoots.parse({ owner, roots: [{ path: root, label: "lab" }] }));
    const report = files.index.report!;
    expect(report.truncated).toBe(true);
    const query = async (operation: unknown) =>
      DeviceFileReply.parse(
        await files.index.answer(
          DeviceFileQuery.parse({
            id: crypto.randomUUID(),
            operation,
            owner,
            revision: report.revision,
            expires: new Date(Date.now() + 30000).toISOString(),
          }),
        ),
      );
    const result = await query({ op: "search", query: "Lumio fixture" });
    expect(result.content).toBeUndefined();
    const { key, revision, excerpt } = result.hits[0]!;
    expect(excerpt).toContain("[1] Lumio fixture");
    expect((await query({ op: "read", key, revision })).hits[0]?.text).toContain("[1] Lumio fixture");
    expect((await query({ op: "content", key, revision })).content).toBe(bytes.toString("base64"));
    const large = (await query({ op: "search", query: "large.md" })).hits[0]!;
    expect(
      (await query({ op: "read", key: large.key, revision: large.revision, offset: 12000 })).hits[0]?.text,
    ).toBe("tail");
    await Bun.write(join(root, "report.pdf"), "updated");
    expect((await query({ op: "content", key, revision })).state).toBe("changed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
