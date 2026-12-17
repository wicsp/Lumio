// bun run apps/web/test/serve-discussion-layout.ts, then open the printed loopback URL.
// Serve the real desk components and production styles without a Hub or user credentials.
import { buildAssets } from "../src/build.ts";

const assets = await buildAssets();
const bundle = await Bun.build({
  entrypoints: [import.meta.dir + "/browser/discussion-layout.ts"],
  target: "browser",
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!bundle.success) throw new Error(bundle.logs.join("\n"));
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/test.js") return new Response(bundle.outputs[0]);
    if (pathname === "/desk.css") return new Response(assets.css, { headers: { "Content-Type": "text/css" } });
    if (assets.font && pathname === "/" + assets.font.name) return new Response(Buffer.from(assets.font.base64, "base64"));
    return new Response(`<!doctype html><meta charset="utf-8"><title>Discussion layout</title>
      <link rel="stylesheet" href="/desk.css"><body><div id="app"></div><script type="module" src="/test.js"></script>`,
      { headers: { "Content-Type": "text/html" } });
  },
});
console.log(server.url.href);
