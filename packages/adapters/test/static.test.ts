import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { staticRoute } from "../src/index.ts";

describe("console static files", () => {
  it("serves the console with CSP; SPA entry paths get index.html; nothing outside the folder (.., symlinks, unknown types)", async () => {
    const data = await mkdtemp(join(tmpdir(), "rt-static-"));
    const pub = join(data, "public");
    await mkdir(pub);
    await writeFile(join(pub, "index.html"), "<p>console</p>");
    await writeFile(join(pub, "app.js"), "export {}");
    await writeFile(join(data, "secret.js"), "nope");
    await symlink(join(data, "secret.js"), join(pub, "leak.js"));
    await writeFile(join(pub, "notes.txt"), "x");
    await mkdir(join(pub, "assets"));
    await writeFile(join(pub, "assets", "index-Dx63UCTO.js"), "export {}");
    const home = await startHome({ data: join(data, "d"), ownerId: "leo", llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async () => fauxAssistantMessage("好") } });
    const gw = await serveGateway(home, { token: "t", routes: [staticRoute(pub)] });
    const base = `http://127.0.0.1:${gw.port}`;
    const r = await fetch(`${base}/`);
    expect(await r.text()).toBe("<p>console</p>");
    expect(r.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await (await fetch(`${base}/approve/3`)).text()).toBe("<p>console</p>");
    expect((await fetch(`${base}/app.js`)).headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${base}/app.js`)).headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${base}/assets/index-Dx63UCTO.js`)).headers.get("cache-control")).toContain("immutable"); // Vite 的产物带 hash，长缓存
    expect((await fetch(`${base}/leak.js`)).status).toBe(404);
    expect((await fetch(`${base}/%2e%2e/secret.js`)).status).toBe(404);
    expect((await fetch(`${base}/notes.txt`)).status).toBe(404);
    expect((await fetch(`${base}/app.js`, { method: "POST" })).status).toBe(404);
    await gw.close();
    await home.stop();
  });

  it("the shipped console has no inline scripts and the service worker loads nothing remote", async () => {
    const { readFile } = await import("node:fs/promises");
    const dir = join(import.meta.dirname, "../../../apps/web");
    const sw = await readFile(join(dir, "public/sw.js"), "utf8");
    expect(sw).not.toMatch(/importScripts|import\s/);
    expect(sw).not.toMatch(/eval\(|new Function/);
    const index = await readFile(join(dir, "index.html"), "utf8");
    expect(index).not.toMatch(/<script(?![^>]*src="\/)/); // 没有内联脚本（CSP 不许）
  });
});
