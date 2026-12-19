import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFeishuApi } from "../src/api.ts";

type Req = { method: string; path: string; body: any; auth?: string };
function fakeFetch(handler: (r: Req) => object) {
  const reqs: Req[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const r: Req = { method: init.method ?? "GET", path: url.replace("https://open.feishu.cn/open-apis", ""), body: init.body ? JSON.parse(String(init.body)) : undefined, auth: (init.headers as Record<string, string>).authorization };
    reqs.push(r);
    return new Response(JSON.stringify(handler(r)));
  }) as unknown as typeof fetch;
  return { f, reqs };
}
let tokens = 0;
const tokenOk = (r: Req) => (r.path.startsWith("/auth/") ? { code: 0, tenant_access_token: `t${++tokens}`, expire: 7200 } : undefined);

describe("feishu api", () => {
  it("caches the tenant token, and refreshes it once when Feishu says it is invalid", async () => {
    let failOnce = true;
    const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (failOnce && r.path.startsWith("/bot") ? ((failOnce = false), { code: 99991663, msg: "invalid token" }) : { code: 0, bot: { open_id: "ou_bot", app_name: "助理" } }));
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: f });
    expect(await api.botInfo()).toEqual({ openId: "ou_bot", name: "助理" });
    await api.botInfo();
    expect(reqs.filter((r) => r.path.startsWith("/auth/"))).toHaveLength(2); // 第一次 + 失效后刷新一次，之后用缓存
    expect(reqs.at(-1)!.auth).toBe(reqs[3]!.auth); // [令牌, 失败, 刷新令牌, 成功, 用缓存]
  });

  it("a reply that fails (old or recalled message) is sent as a new message in the chat", async () => {
    const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (r.path.includes("/reply") ? { code: 230011, msg: "message recalled" } : { code: 0, data: { message_id: "om_new" } }));
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: f });
    expect(await api.reply({ messageId: "om_old", chatId: "oc_1" }, { card: { x: 1 }, text: "hi" })).toBe("om_new");
    const create = reqs.find((r) => r.path.startsWith("/im/v1/messages?receive_id_type=chat_id"))!;
    expect(create.body).toMatchObject({ receive_id: "oc_1", msg_type: "interactive" });
  });

  it("a card Feishu rejects is resent as plain text", async () => {
    const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (r.body?.msg_type === "interactive" ? { code: 230099, msg: "invalid user resource" } : { code: 0, data: { message_id: "om_t" } }));
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: f });
    expect(await api.sendToUser("ou_1", { card: { x: 1 }, text: "纯文字版" })).toBe("om_t");
    expect(JSON.parse(reqs.at(-1)!.body.content)).toEqual({ text: "纯文字版" });
  });

  it("asks for the raw card content when reading a message; a user name it can't read is undefined", async () => {
    const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (r.path.startsWith("/contact") ? { code: 99991672, msg: "no permission" } : { code: 0, data: { items: [{ message_id: "om_1", chat_id: "oc_1", msg_type: "interactive", body: { content: '{"json_card":"{}"}' } }] } }));
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: f });
    expect((await api.getMessage("om_1"))!.message_type).toBe("interactive");
    expect(reqs.at(-1)!.path).toContain("card_msg_content_type=raw_card_content");
    expect(await api.userName("ou_x")).toBeUndefined();
  });

  it("a network error or unreadable answer is not retried as text or as a new message (it may have gone out)", async () => {
    let posts = 0;
    const f = (async (url: string, init: RequestInit) => {
      if (url.includes("/auth/")) return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
      posts++;
      if (init.method === "POST" && url.includes("/reply")) return new Response("<html>502</html>", { status: 502 });
      throw new Error("network");
    }) as unknown as typeof fetch;
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: f });
    await expect(api.reply({ messageId: "om_1", chatId: "oc_1" }, { card: {}, text: "hi" })).rejects.toThrow();
    expect(posts).toBe(1);
    await expect(api.sendToUser("ou_1", { card: {}, text: "hi" })).rejects.toThrow("network");
    expect(posts).toBe(2);
  });

  it("downloads an attachment to a file; one over the size limit is refused and leaves nothing behind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-dl-"));
    const f = (async (url: string) => {
      if (url.includes("/auth/")) return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
      expect(url).toContain("/im/v1/messages/om_1/resources/img_1?type=image");
      return new Response(new Uint8Array(2000), { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: f });
    await api.download("om_1", "img_1", "image", join(dir, "a.png"));
    expect((await stat(join(dir, "a.png"))).size).toBe(2000);
    await expect(api.download("om_1", "img_1", "image", join(dir, "b.png"), 1000)).rejects.toThrow("太大");
    await expect(readFile(join(dir, "b.png"))).rejects.toThrow();
  });

  it("sends a picture through the images upload and a pdf through the files upload, as a reply", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-up-"));
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "图.png"), "png");
    await writeFile(join(dir, "报告.pdf"), "pdf");
    const calls: { url: string; body: any }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      if (url.includes("/auth/")) return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
      calls.push({ url: url.replace("https://open.feishu.cn/open-apis", ""), body: init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : "<blob>"])) : JSON.parse(String(init.body)) });
      if (url.endsWith("/im/v1/images")) return new Response(JSON.stringify({ code: 0, data: { image_key: "img_k" } }));
      if (url.endsWith("/im/v1/files")) return new Response(JSON.stringify({ code: 0, data: { file_key: "file_k" } }));
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_x" } }));
    }) as unknown as typeof fetch;
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: f });
    await api.sendFile({ messageId: "om_1", chatId: "oc_1" }, join(dir, "图.png"));
    await api.sendFile({ openId: "ou_1" }, join(dir, "报告.pdf"));
    expect(calls[0]).toMatchObject({ url: "/im/v1/images", body: { image_type: "message", image: "<blob>" } });
    expect(calls[1]).toMatchObject({ url: "/im/v1/messages/om_1/reply", body: { msg_type: "image", content: JSON.stringify({ image_key: "img_k" }) } });
    expect(calls[2]).toMatchObject({ url: "/im/v1/files", body: { file_type: "pdf", file_name: "报告.pdf" } });
    expect(calls[3]).toMatchObject({ url: "/im/v1/messages?receive_id_type=open_id", body: { receive_id: "ou_1", msg_type: "file" } });
  });

  it("rate limited (429 / 99991400 / 230020): waits (Retry-After when given) and tries again; gives up after 3 retries without falling back to text or a new message", async () => {
    const reqs: { path: string; type?: string }[] = [];
    let limited = 2;
    const mk = (always: boolean) =>
      (async (url: string, init: RequestInit) => {
        const path = url.replace("https://open.feishu.cn/open-apis", "");
        if (path.startsWith("/auth/")) return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
        reqs.push({ path, type: init.body ? JSON.parse(String(init.body)).msg_type : undefined });
        if (always) return new Response(JSON.stringify({ code: 230020, msg: "frequency limit" }));
        if (limited-- > 0) return new Response(JSON.stringify({ code: 99991400, msg: "request trigger frequency limit" }), { status: 429, headers: { "retry-after": "0" } });
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_ok" } }));
      }) as unknown as typeof fetch;
    const api = createFeishuApi({ appId: "a", appSecret: "s", fetch: mk(false), retryBaseMs: 1 });
    expect(await api.reply({ messageId: "om_1", chatId: "oc_1" }, { card: { x: 1 }, text: "hi" })).toBe("om_ok");
    expect(reqs.map((r) => r.type)).toEqual(["interactive", "interactive", "interactive"]);
    reqs.length = 0;
    const stuck = createFeishuApi({ appId: "a", appSecret: "s", fetch: mk(true), retryBaseMs: 1 });
    await expect(stuck.reply({ messageId: "om_1", chatId: "oc_1" }, { card: { x: 1 }, text: "hi" })).rejects.toThrow("限流");
    expect(reqs).toHaveLength(4);
    expect(reqs.every((r) => r.type === "interactive" && r.path.includes("/reply"))).toBe(true);
  });
});
