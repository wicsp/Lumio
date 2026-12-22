import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { Inventory, FileHeartbeat, DeviceFileQuery } from "@lumio/schema";
import { DeviceFiles } from "../src/device-files.ts";
import { pdfText } from "../src/file-tools.ts";
test("owner scope, negotiated query, exact duplicates, durable offline coverage and revocation", async () => {
  using db = new Database(":memory:");
  const broker = new DeviceFiles({ db });
  const owner = "act_00000000000000000000000001",
    device = "act_00000000000000000000000002";
  const inventory = Inventory.parse({
    owner,
    revision: "d".repeat(64),
    scanned: new Date().toISOString(),
    roots: ["foo"],
    files: 2,
    bytes: 44,
    hashed: 2,
    unreadable: 0,
    truncated: false,
    duplicateFiles: 1,
    duplicateBytes: 22,
    types: [],
  });
  const frame = FileHeartbeat.parse({ inventory, replies: [] });
  broker.sync(device, frame);
  expect(broker.inventory(device)).toEqual([]);
  const pending = broker.run(owner, { op: "search", query: "test" });
  const q = DeviceFileQuery.parse(broker.sync(device, frame));
  expect(broker.sync(owner, frame)).toBeUndefined();
  const hit = {
    name: "test.md",
    source: "foo",
    verification: "content",
    key: "a".repeat(64),
    revision: "e".repeat(64),
    modified: inventory.scanned,
    bytes: 22,
  };
  broker.sync(
    device,
    FileHeartbeat.parse({
      inventory,
      replies: [{ id: q.id, state: "ok", hits: [hit, { ...hit, key: "b".repeat(64) }] }],
    }),
  );
  const result = await pending;
  expect(result.files[0]!.copies).toHaveLength(1);
  expect(result.coverage[0]?.state).toBe("ok");
  const restarted = new DeviceFiles({ db });
  expect((await restarted.run(owner, q.operation)).coverage.every((c) => c.state === "offline")).toBe(true);
  broker.sync(device, { inventory: null, replies: [] });
  expect(broker.inventory(owner).some((s) => s.device === device)).toBe(false);
});

test("desk PDF reads actual page text, without a remote extractor", async () => {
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
  expect(await pdfText(bytes)).toContain("Lumio fixture");
});

test("citations keep different copies distinct, reject invented IDs and never guess between versions", async () => {
  const {bindFiles, TurnFiles, citeFile} = await import("../src/file-citations.ts");
  const records = new TurnFiles();
  const device = "act_00000000000000000000000002";
  const make = (name:string, key:string, revision:string) => ({
    source:"lab", name, bytes:12, modified:new Date().toISOString(), verification:"content" as const,
    ref:"file:"+device+":"+key+":"+revision, key, revision
  });
  const a = make("A/paper.typ", "a".repeat(64), "c".repeat(64));
  const b = make("B/paper.typ", "b".repeat(64), a.revision);
  records.record("alice","one",[a,b]);
  expect(records.list("bob",["one"])).toEqual([]);
  expect(records.list("alice",["two"])).toEqual([]);
  const files = records.list("alice",["one"]);
  const text = bindFiles("`A/paper.typ` {{file:1}} `paper.typ`",files);
  expect(text).toEqual(citeFile(files[0]!)+" "+citeFile(files[1]!)+" `paper.typ`");
  expect(bindFiles(text, files)).toBe(text);
  expect(bindFiles("`lab / A/paper.typ`", [], text)).toBe(citeFile(files[0]!));
  expect(()=>bindFiles("{{file:4}}",files)).toThrow();
  expect(()=>bindFiles("`A/paper.typ` · `"+b.ref+"`",files)).toThrow();
  records.record("alice","two",[make(a.name,a.key,"f".repeat(64))]);
  expect(bindFiles("`A/paper.typ`", records.list("alice",["one","two"]))).toBe("`A/paper.typ`");
});
