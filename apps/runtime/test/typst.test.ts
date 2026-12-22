import { expect, test } from "bun:test";
import { mkdtemp, rm, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { TypstInputs, TypstDelivery } from "@lumio/schema";
import { buildTypst } from "../src/typst.ts";

test("Typst only accepts explicit relative dependencies and requires evidence", () => {
  for (const p of [
    "../private.txt",
    "/data.csv",
    "x/../x.csv",
    ".env.txt",
    "MAIN.typ",
    "build.json",
    "x.sh",
    "data*.csv",
    "file?.csv",
  ]) {
    expect(TypstInputs.safeParse({ files: ["main.typ", "sources.md", p] }).success).toBe(false);
  }
  expect(TypstInputs.safeParse({ files: ["main.typ"] }).success).toBe(false);
});
test.skipIf(!Bun.which("typst") || !Bun.which("zip") || !Bun.which("unzip"))(
  "Typst editions rebuild in isolation, reject symlinks, preserve originals",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "typst-fixture-"));
    const path = (name: string) => join(dir, name);
    try {
      await writeFile(path("typst.json"), JSON.stringify({ files: ["main.typ", "sources.md"] }));
      await writeFile(path("main.typ"), '= Test\n#read("sources.md")');
      await writeFile(path("extra.txt"), "Not included");
      await symlink("extra.txt", path("sources.md"));
      await expect(buildTypst(dir, path("Demo1"))).rejects.toThrow("input");
      await unlink(path("sources.md"));
      await writeFile(path("sources.md"), "First");
      const first = TypstDelivery.parse(await buildTypst(dir, path("Demo1")));
      expect(first.inputs.map((x) => x.path)).toEqual(["main.typ", "sources.md"]);
      await writeFile(path("sources.md"), "Second");
      await expect(buildTypst(dir, path("Demo1"))).rejects.toThrow();
      expect((await buildTypst(dir, path("Demo2"))).pdf).not.toBe(first.pdf);
      await writeFile(path("main.typ"), '#read("extra.txt")');
      await expect(buildTypst(dir, path("Demo3"))).rejects.toThrow();
      expect(await Bun.file(path("Demo3/Demo3.lumio.json")).exists()).toBe(false);
      for (const ext of ["pdf", "zip"] as const)
        expect(
          createHash("sha256")
            .update(await readFile(path("Demo1/Demo1." + ext)))
            .digest("hex"),
        ).toBe(first[ext]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);
