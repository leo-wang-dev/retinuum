import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createWechatApi, qrLogin, WechatError, WechatFileError } from "../src/api.ts";

type Req = { url: string; method: string; headers: Record<string, string>; body: any };
function fakeFetch(handler: (r: Req) => Response | object | Promise<Response | object>) {
  const reqs: Req[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const r: Req = { url: String(url), method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string>, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body };
    reqs.push(r);
    const out = await handler(r);
    return out instanceof Response ? out : new Response(JSON.stringify(out));
  }) as unknown as typeof fetch;
  return { f, reqs };
}
const BASE = "https://ilinkai.weixin.qq.com";
const enc = (data: Buffer, key: Buffer) => {
  const c = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([c.update(data), c.final()]);
};

describe("wechat api", () => {
  it("sends text with the bot token, the user's context token and a fresh client id", async () => {
    const { f, reqs } = fakeFetch(() => ({ ret: 0 }));
    const api = createWechatApi({ token: "secret-token", fetch: f });
    await api.sendText("u1@im.wechat", "你好", "ctx-1");
    await api.sendText("u1@im.wechat", "再见");
    expect(reqs[0]!.url).toBe(`${BASE}/ilink/bot/sendmessage`);
    expect(reqs[0]!.headers.Authorization).toBe("Bearer secret-token");
    expect(reqs[0]!.headers.AuthorizationType).toBe("ilink_bot_token");
    expect(reqs[0]!.body.msg).toMatchObject({ to_user_id: "u1@im.wechat", message_type: 2, message_state: 2, context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "你好" } }] });
    expect(reqs[0]!.body.base_info.channel_version).toBeTruthy();
    // 没有 context token 也照发（YOS：不要把「可能发不出」提前变成「一定不发」）
    expect(reqs[1]!.body.msg.context_token).toBeUndefined();
    expect(reqs[0]!.body.msg.client_id).not.toBe(reqs[1]!.body.msg.client_id);
  });

  it("a refusal that only carries errcode (no ret) is an error, not a success (YOS bf93bf4)", async () => {
    const { f } = fakeFetch(() => ({ errcode: -2, errmsg: "prepare failed" }));
    const api = createWechatApi({ token: "t", fetch: f });
    const err = await api.sendText("u1", "hi").catch((e) => e);
    expect(err).toBeInstanceOf(WechatError);
    expect(err.code).toBe(-2);
    const ret = createWechatApi({ token: "t", fetch: fakeFetch(() => ({ ret: -14 })).f });
    expect((await ret.sendText("u1", "hi").catch((e) => e)).code).toBe(-14);
  });

  it("long poll: returns messages and the next cursor; -14 is a WechatError the poller can recognise", async () => {
    let n = 0;
    const { f, reqs } = fakeFetch(() => (++n === 1 ? { ret: 0, msgs: [{ message_id: 1 }], get_updates_buf: "c2" } : { ret: -1, errcode: -14, errmsg: "session timeout" }));
    const api = createWechatApi({ token: "t", fetch: f });
    expect(await api.getUpdates("c1")).toEqual({ msgs: [{ message_id: 1 }], cursor: "c2" });
    expect(reqs[0]!.body.get_updates_buf).toBe("c1");
    expect((await api.getUpdates("c2").catch((e) => e)).code).toBe(-14);
  });

  it("ids past 2^53 come back as their exact digits (as strings), so two different messages never collapse into one id", async () => {
    const raw = '{"ret":0,"msgs":[{"message_id":12345678901234567891,"seq":7,"text":"单号 98765432109876543210"},{"message_id":12345678901234567892}],"get_updates_buf":"c2"}';
    const api = createWechatApi({ token: "t", fetch: fakeFetch(() => new Response(raw)).f });
    const { msgs } = await api.getUpdates("c1");
    expect(msgs.map((m) => m.message_id)).toEqual(["12345678901234567891", "12345678901234567892"]);
    expect(msgs[0].seq).toBe(7); // 小的照样是数字
    expect(msgs[0].text).toBe("单号 98765432109876543210"); // 字符串里的长数字不动
  });

  it("an HTTP error or unreadable answer throws (and is not a WechatError: we don't know whether it went out)", async () => {
    const api = createWechatApi({ token: "t", fetch: fakeFetch(() => new Response("<html>502</html>", { status: 502 })).f });
    const err = await api.sendText("u1", "hi").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(WechatError);
  });

  it("typing: asks getconfig for a ticket (with the context token), then sendtyping on/off", async () => {
    const { f, reqs } = fakeFetch((r) => (r.url.endsWith("/getconfig") ? { ret: 0, typing_ticket: "tk" } : { ret: 0 }));
    const api = createWechatApi({ token: "t", fetch: f });
    expect(await api.typingTicket("u1", "ctx")).toBe("tk");
    await api.sendTyping("u1", "tk", true);
    await api.sendTyping("u1", "tk", false);
    expect(reqs[0]!.body).toMatchObject({ ilink_user_id: "u1", context_token: "ctx" });
    expect(reqs.slice(1).map((r) => r.body.status)).toEqual([1, 2]);
  });

  it("downloads and decrypts a CDN file (AES-128-ECB, key as base64 of hex)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const plain = Buffer.from("文件内容");
    const { f, reqs } = fakeFetch(() => new Response(enc(plain, key)));
    const api = createWechatApi({ token: "t", fetch: f });
    await api.download({ param: "p=1&x", aesKey: Buffer.from(key.toString("hex")).toString("base64") }, join(dir, "a.txt"));
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("文件内容");
    expect(reqs[0]!.url).toBe("https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=p%3D1%26x");
    // 图片的 aeskey 可能是直接的 hex；key 是原始 16 字节 base64 也认
    await api.download({ param: "q", aesHex: key.toString("hex") }, join(dir, "b.txt"));
    await api.download({ param: "q", aesKey: key.toString("base64") }, join(dir, "c.txt"));
    expect(await readFile(join(dir, "c.txt"), "utf8")).toBe("文件内容");
  });

  it("an image without any AES key is a plain file on the CDN: saved as downloaded (same as YOS inbound-media / the iLink plugin)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const api = createWechatApi({ token: "t", fetch: fakeFetch(() => new Response(jpeg)).f });
    await api.download({ param: "p" }, join(dir, "image.jpg"));
    expect(await readFile(join(dir, "image.jpg"))).toEqual(jpeg);
  });

  it("a download URL from the server must be https on qq.com; redirects off qq.com are refused; too big is refused and leaves nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    const api = createWechatApi({
      token: "t",
      fetch: fakeFetch((r) => (r.url.includes("hop") ? new Response(null, { status: 302, headers: { location: "https://evil.example.com/x" } }) : new Response(new Uint8Array(2000)))).f,
    });
    await expect(api.download({ url: "http://cdn.qq.com/x" }, join(dir, "a"))).rejects.toThrow("不受信");
    await expect(api.download({ url: "https://qq.com.evil.com/x" }, join(dir, "a"))).rejects.toThrow("不受信");
    await expect(api.download({ url: "https://evilqq.com/x" }, join(dir, "a"))).rejects.toThrow("不受信");
    await expect(api.download({ url: "https://cdn.qq.com/hop" }, join(dir, "a"))).rejects.toThrow("不受信");
    await expect(api.download({ url: "https://cdn.qq.com/big" }, join(dir, "b"), 1000)).rejects.toThrow("太大");
    await expect(readFile(join(dir, "b"))).rejects.toThrow();
    await api.download({ url: "https://x.weixin.qq.com/ok" }, join(dir, "c")); // 没有 key 的图片原样存
    expect((await readFile(join(dir, "c"))).length).toBe(2000);
  });

  it("a slow but flowing download is not killed by a total timeout; one that stalls is (YOS f4b0059)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    const slow = () =>
      new ReadableStream({
        async start(c) {
          for (let i = 0; i < 6; i++) {
            await new Promise((r) => setTimeout(r, 40));
            c.enqueue(new Uint8Array(10));
          }
          c.close();
        },
      });
    const stuck = (signal?: AbortSignal | null) =>
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(10));
          signal?.addEventListener("abort", () => c.error(new Error("aborted")));
        },
      });
    const f = (async (url: string, init: RequestInit) => new Response(url.includes("slow") ? slow() : stuck(init.signal))) as unknown as typeof fetch;
    const api = createWechatApi({ token: "t", fetch: f, stallMs: 100 });
    await api.download({ url: "https://cdn.qq.com/slow" }, join(dir, "s")); // 共 240ms > stallMs，但一直在流
    expect((await readFile(join(dir, "s"))).length).toBe(60);
    await expect(api.download({ url: "https://cdn.qq.com/stuck" }, join(dir, "t"))).rejects.toThrow();
    await expect(readFile(join(dir, "t"))).rejects.toThrow();
  });
});

describe("wechat api: sending a file", () => {
  const CDN = "https://novac2c.cdn.weixin.qq.com/c2c";
  /** 假 iLink + CDN：getuploadurl 给 upload_param（或 upload_full_url），CDN 回 x-encrypted-param。 */
  const fileFetch = (o: { fullUrl?: string; cdn?: (n: number) => Response } = {}) => {
    let cdnCalls = 0;
    return fakeFetch((r) => {
      if (r.url.endsWith("/getuploadurl")) return { ret: 0, ...(o.fullUrl ? { upload_full_url: o.fullUrl } : { upload_param: "up-param" }) };
      if (r.url.endsWith("/sendmessage")) return { ret: 0 };
      return o.cdn?.(++cdnCalls) ?? new Response(null, { headers: { "x-encrypted-param": "dl-param" } });
    });
  };

  it("encrypts with a fresh AES-128 key, uploads to the CDN, then sends a file message with the context token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    const plain = Buffer.from("周报内容".repeat(10));
    await writeFile(join(dir, "周报.pdf"), plain);
    const { f, reqs } = fileFetch();
    const api = createWechatApi({ token: "t", fetch: f });
    await api.sendFile("u1@im.wechat", join(dir, "周报.pdf"), "ctx-1");
    expect(reqs.map((r) => r.url.split("?")[0])).toEqual([`${BASE}/ilink/bot/getuploadurl`, `${CDN}/upload`, `${BASE}/ilink/bot/sendmessage`]);
    const up = reqs[0]!.body;
    const key = Buffer.from(up.aeskey, "hex");
    expect(key.length).toBe(16);
    expect(up).toMatchObject({ media_type: 3, to_user_id: "u1@im.wechat", rawsize: plain.length, rawfilemd5: createHash("md5").update(plain).digest("hex"), no_need_thumb: true });
    // CDN 收到的是密文，用这把 key 能解回原文
    const cdn = reqs[1]!;
    expect(new URL(cdn.url).searchParams.get("encrypted_query_param")).toBe("up-param");
    expect(new URL(cdn.url).searchParams.get("filekey")).toBe(up.filekey);
    const body = Buffer.from(cdn.body as Uint8Array);
    expect(body.length).toBe(up.filesize);
    const d = createDecipheriv("aes-128-ecb", key, null);
    expect(Buffer.concat([d.update(body), d.final()])).toEqual(plain);
    expect(reqs[2]!.body.msg).toMatchObject({
      to_user_id: "u1@im.wechat",
      context_token: "ctx-1",
      message_type: 2,
      item_list: [{ type: 4, file_item: { file_name: "周报.pdf", len: String(plain.length), media: { encrypt_query_param: "dl-param", aes_key: Buffer.from(up.aeskey).toString("base64"), encrypt_type: 1 } } }],
    });
  });

  it("an image goes out as an image message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    await writeFile(join(dir, "图.PNG"), Buffer.alloc(100, 7));
    const { f, reqs } = fileFetch();
    await createWechatApi({ token: "t", fetch: f }).sendFile("u1", join(dir, "图.PNG"));
    expect(reqs[0]!.body.media_type).toBe(1);
    const item = reqs[2]!.body.msg.item_list[0];
    expect(item.type).toBe(2);
    expect(item.image_item).toMatchObject({ media: { encrypt_query_param: "dl-param" }, mid_size: 112 });
  });

  it("an upload_full_url from the server is only used on the CDN host's /upload over https", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    await writeFile(join(dir, "a.txt"), "x");
    const ok = fileFetch({ fullUrl: `${CDN}/upload?encrypted_query_param=full` });
    await createWechatApi({ token: "t", fetch: ok.f }).sendFile("u1", join(dir, "a.txt"));
    expect(ok.reqs[1]!.url).toBe(`${CDN}/upload?encrypted_query_param=full`);
    for (const bad of ["https://evil.example.com/c2c/upload", `${CDN}/other`, "http://novac2c.cdn.weixin.qq.com/c2c/upload"]) {
      const { f, reqs } = fileFetch({ fullUrl: bad });
      await expect(createWechatApi({ token: "t", fetch: f }).sendFile("u1", join(dir, "a.txt"))).rejects.toThrow("不受信");
      expect(reqs).toHaveLength(1); // 没传、没发
    }
  });

  it("a CDN 5xx is retried (at most 3 uploads; nothing is sent yet, so no duplicate); a 4xx or a missing download param is not", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    await writeFile(join(dir, "a.txt"), "x");
    const flaky = fileFetch({ cdn: (n) => (n < 3 ? new Response(null, { status: 502 }) : new Response(null, { headers: { "x-encrypted-param": "dl" } })) });
    await createWechatApi({ token: "t", fetch: flaky.f }).sendFile("u1", join(dir, "a.txt"));
    expect(flaky.reqs.filter((r) => r.url.includes("/upload"))).toHaveLength(3);
    expect(flaky.reqs.at(-1)!.url).toBe(`${BASE}/ilink/bot/sendmessage`);
    const denied = fileFetch({ cdn: () => new Response(null, { status: 403 }) });
    await expect(createWechatApi({ token: "t", fetch: denied.f }).sendFile("u1", join(dir, "a.txt"))).rejects.toThrow("403");
    expect(denied.reqs.filter((r) => r.url.includes("/upload"))).toHaveLength(1);
    const noParam = fileFetch({ cdn: () => new Response(null) });
    await expect(createWechatApi({ token: "t", fetch: noParam.f }).sendFile("u1", join(dir, "a.txt"))).rejects.toThrow();
    expect(noParam.reqs.some((r) => r.url.endsWith("/sendmessage"))).toBe(false);
  });

  it("a missing or too-big file is a WechatFileError (a local problem, retrying won't help) and nothing is requested; the message names no path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-wx-"));
    await writeFile(join(dir, "big.bin"), Buffer.alloc(2000));
    const { f, reqs } = fileFetch();
    const api = createWechatApi({ token: "t", fetch: f, maxUploadBytes: 1000 });
    const big = await api.sendFile("u1", join(dir, "big.bin")).catch((e) => e);
    expect(big).toBeInstanceOf(WechatFileError);
    expect(big.message).toContain("太大");
    const gone = await api.sendFile("u1", join(dir, "nope.txt")).catch((e) => e);
    expect(gone).toBeInstanceOf(WechatFileError);
    expect(gone.message).not.toContain(dir);
    expect(reqs).toHaveLength(0);
  });
});

describe("qr login", () => {
  it("shows the QR, follows a redirect host, and returns the session of whoever confirmed", async () => {
    const statuses = [{ status: "wait" }, { status: "scaned" }, { status: "scaned_but_redirect", redirect_host: "sh.ilinkai.weixin.qq.com" }, { status: "confirmed", bot_token: "bt", baseurl: "https://sh.ilinkai.weixin.qq.com", ilink_bot_id: "bot1@im.bot", ilink_user_id: "owner@im.wechat" }];
    const { f, reqs } = fakeFetch((r) => (r.url.includes("get_bot_qrcode") ? { qrcode: "q1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/abc" } : statuses.shift()!));
    const qrs: string[] = [];
    const s = await qrLogin({ fetch: f, onQr: (u) => qrs.push(u), sleep: async () => {} });
    expect(qrs).toEqual(["https://liteapp.weixin.qq.com/q/abc"]);
    expect(s).toMatchObject({ token: "bt", baseUrl: "https://sh.ilinkai.weixin.qq.com", botId: "bot1@im.bot", userId: "owner@im.wechat" });
    expect(reqs.at(-1)!.url.startsWith("https://sh.ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=q1")).toBe(true);
    expect(reqs.at(-1)!.headers.Authorization).toBeUndefined();
  });

  it("an expired QR is replaced (at most 3 times); an account bound elsewhere is an error", async () => {
    let qr = 0;
    const { f } = fakeFetch((r) => (r.url.includes("get_bot_qrcode") ? { qrcode: `q${++qr}`, qrcode_img_content: `u${qr}` } : { status: "expired" }));
    const qrs: string[] = [];
    await expect(qrLogin({ fetch: f, onQr: (u) => qrs.push(u), sleep: async () => {} })).rejects.toThrow("过期");
    expect(qrs).toEqual(["u1", "u2", "u3", "u4"]);
    const bound = fakeFetch((r) => (r.url.includes("get_bot_qrcode") ? { qrcode: "q", qrcode_img_content: "u" } : { status: "binded_redirect" }));
    await expect(qrLogin({ fetch: bound.f, onQr: () => {}, sleep: async () => {} })).rejects.toThrow("已经绑");
  });
});
