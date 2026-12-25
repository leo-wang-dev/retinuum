import { mkdir, mkdtemp, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { openClients, serveGateway, startHome } from "@retinuum/home";
import { describe, expect, it } from "vitest";
import { uploadRoute } from "../src/index.ts";

async function setup(transcribe?: (b: Buffer) => Promise<string>) {
  const data = await mkdtemp(join(tmpdir(), "rt-upload-"));
  const home = await startHome({ data, ownerId: "leo", llm: { modelId: "f", contextWindow: 1e5, maxOutput: 1000, call: async () => fauxAssistantMessage("好") } });
  const clients = openClients(data, "owner-token");
  const adapter = clients.add("mcp", "adapter", { threadPrefix: "mcp-", trust: "owner" });
  const gw = await serveGateway(home, { token: "owner-token", clients, routes: [uploadRoute(data, { transcribe })] });
  const base = `http://127.0.0.1:${gw.port}`;
  const post = (path: string, body: BodyInit, token = "owner-token") => fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body });
  return { data, home, gw, adapter, post, stop: async () => (await gw.close(), await home.stop()) };
}

describe("console uploads and voice input", () => {
  it("saves an owner's file into the persona's owner-dm work dir and returns the line to append", async () => {
    const t = await setup();
    const r = await t.post(`/upload?persona=main&name=${encodeURIComponent("菜单 v2.png")}`, "PNGDATA");
    expect(r.status).toBe(200);
    const { line } = (await r.json()) as { line: string };
    const path = /已存到 (.+)\]$/.exec(line)![1]!;
    expect(line.startsWith("[图片 菜单 v2.png，已存到 ")).toBe(true);
    expect(path.startsWith(join(t.data, "work", "main", "owner-dm", "files"))).toBe(true);
    expect(await readFile(path, "utf8")).toBe("PNGDATA");
    expect((await (await t.post("/upload?persona=main&name=a.pdf", "x")).json()).line).toMatch(/^\[文件 a\.pdf，/);
    await t.stop();
  });

  it("refuses non-owners, unknown personas, and a files/ dir swapped for a symlink", async () => {
    const t = await setup();
    expect((await t.post("/upload?persona=main&name=a", "x", t.adapter)).status).toBe(401);
    expect((await t.post("/upload?persona=main&name=a", "x", "wrong")).status).toBe(401);
    expect((await t.post("/upload?persona=nobody&name=a", "x")).status).toBe(400);
    const dir = join(t.data, "work", "main", "owner-dm", "files");
    await mkdir(join(dir, ".."), { recursive: true });
    await symlink(tmpdir(), dir);
    expect((await t.post("/upload?persona=main&name=a", "x")).status).toBe(500);
    await t.stop();
  });

  it("transcribes owner audio; says so when no recognizer is configured", async () => {
    const t = await setup(async (b) => `听到 ${b.length} 字节`);
    expect(await (await t.post("/transcribe", "abcd")).json()).toEqual({ text: "听到 4 字节" });
    expect((await t.post("/transcribe", "abcd", t.adapter)).status).toBe(401);
    await t.stop();
    const u = await setup();
    expect((await u.post("/transcribe", "abcd")).status).toBe(501);
    await u.stop();
  });
});
