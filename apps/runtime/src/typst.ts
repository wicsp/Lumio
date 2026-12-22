import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { containsSensitiveText } from "@lumio/foundation";
import { DEVICE_CONTENT_LIMIT, TypstDelivery, TypstEdition, TypstInputs } from "@lumio/schema";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const flags = [
  "--root",
  ".",
  "--ignore-system-fonts",
  "--font-path",
  "fonts",
  "--creation-timestamp",
  "0",
  "--package-path",
  "packages",
  "--package-cache-path",
  "packages",
];
const invalid = (code: string): never => {
  throw new Error(code);
};

async function input(root: string, name: string, limit: number) {
  const path = join(root, name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || (await realpath(path)) !== path)
    return invalid("input: " + name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const now = await file.stat();
    if (now.dev !== stat.dev || now.ino !== stat.ino || now.size !== stat.size) return invalid("changed: " + name);
    const data = Buffer.alloc(stat.size);
    for (let pos = 0; pos < data.length; ) {
      const read = await file.read(data, pos, data.length - pos, pos);
      if (!read.bytesRead) return invalid("changed: " + name);
      pos += read.bytesRead;
    }
    if ((await file.stat()).ctimeMs !== stat.ctimeMs) return invalid("changed: " + name);
    if (!/\.(?:png|jpe?g|pdf|ttf|otf|webp)$/i.test(name) && containsSensitiveText(data.toString("utf8")))
      return invalid("sensitive: " + name);
    return data;
  } finally {
    await file.close();
  }
}

// Local command only. No user-provided shell strings or implicit directory uploads.
export async function buildTypst(source: string, destination: string) {
  const root = await realpath(source),
    out = resolve(destination);
  const edition = TypstEdition.parse(basename(out));
  const config = TypstInputs.parse(JSON.parse((await input(root, "typst.json", 32768)).toString("utf8")));
  const work = await realpath(await mkdtemp(join(tmpdir(), "lumio-typst-")));
  const stage = join(work, "source"),
    verify = join(work, "verify");
  const env = {
    PATH: process.env.PATH,
    HOME: work,
    TZ: "UTC",
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
  };
  const run = (cwd: string, tool: string, args: string[]) =>
    execFileSync(tool, args, {
      cwd,
      env,
      timeout: 60000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    }).trim();
  try {
    await mkdir(stage);
    const compiler = run(work, "typst", ["--version"]);
    const inputs = [];
    let remaining = DEVICE_CONTENT_LIMIT;
    for (const path of config.files) {
      const bytes = await input(root, path, remaining);
      remaining -= bytes.length;
      await mkdir(dirname(join(stage, path)), { recursive: true });
      await writeFile(join(stage, path), bytes, { flag: "wx" });
      inputs.push({ path, sha256: sha(bytes) });
    }
    await writeFile(join(stage, "typst.json"), JSON.stringify(config, null, 2));
    const compile = async (cwd: string) => {
      await mkdir(join(cwd, "fonts"), { recursive: true });
      await mkdir(join(cwd, "packages"), { recursive: true });
      const pdf = join(work, basename(cwd) + ".pdf");
      const deps = join(work, basename(cwd) + ".json");
      const result = Bun.spawnSync(["typst", "compile", ...flags, "--deps", deps, "main.typ", pdf], {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60000,
      });
      if (!result.success || result.stderr.length)
        return invalid(result.stderr.toString().slice(0, 1400) || "compile");
      const paths = JSON.parse(await readFile(deps, "utf8")).inputs;
      if (
        !Array.isArray(paths) ||
        !paths.every((p) => typeof p === "string" && config.files.some((f) => resolve(cwd, f) === resolve(cwd, p)))
      )
        return invalid("dependencies");
      const bytes = await input(work, basename(pdf), DEVICE_CONTENT_LIMIT);
      if (bytes.subarray(0, 5).toString() !== "%PDF-") return invalid("PDF");
      return bytes;
    };
    const pdf = await compile(stage);
    const build = { format: "lumio-typst-1", edition, compiler, entry: "main.typ", inputs, pdf: sha(pdf) };
    await writeFile(join(stage, "build.json"), JSON.stringify(build, null, 2));
    await writeFile(
      join(stage, "BUILD.md"),
      [
        "# " + edition,
        "",
        compiler,
        "",
        "Run in the extracted directory.",
        "",
        "    typst compile " + flags.join(" ") + " main.typ report.pdf",
        "",
        "PDF SHA-256  " + build.pdf,
        "",
        "See sources.md for evidence and build.json for input checksums.",
        "",
      ].join("\n"),
    );
    const archive = join(work, "source.zip");
    run(stage, "zip", ["-q", "-X", archive, ...config.files, "typst.json", "build.json", "BUILD.md"]);
    const zip = await input(work, "source.zip", DEVICE_CONTENT_LIMIT);
    await mkdir(verify);
    run(verify, "unzip", ["-q", archive]);
    for (const file of inputs)
      if (sha(await input(verify, file.path, DEVICE_CONTENT_LIMIT)) !== file.sha256) return invalid("archive");
    if (!(await compile(verify)).equals(pdf)) return invalid("rebuild");
    const manifest = TypstDelivery.parse({ ...build, zip: sha(zip) });
    // mkdir is the exclusive edition claim. Publish the receipt last.
    await mkdir(out, { mode: 0o700 });
    const save = (ext: string, bytes: Buffer | string) =>
      writeFile(join(out, edition + ext), bytes, { flag: "wx", mode: 0o600 });
    await save(".pdf", pdf);
    await save(".zip", zip);
    await save(".lumio.json", JSON.stringify(manifest, null, 2));
    return manifest;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
