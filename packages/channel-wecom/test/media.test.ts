import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptMedia, downloadMedia } from "../src/index.ts";

// 企微的加密：AES-256-CBC、iv 是 key 前 16 字节、PKCS#7 填充到 32 字节
function encrypt(plain: Buffer, key: Buffer): Buffer {
  const pad = 32 - (plain.length % 32);
  const c = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), c.final()]);
}

const key = randomBytes(32);
const aes = key.toString("base64");

function fakeFetch(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const f = (async (u: URL | string) => {
    calls.push(String(u));
    const r = routes[String(u)];
    if (!r) throw new Error(`unexpected ${u}`);
    return r();
  }) as typeof fetch;
  return { f, calls };
}

describe("wecom media", () => {
  it("decrypts with 32-byte PKCS#7 padding (Node's 16-byte default would fail)", () => {
    const plain = Buffer.from("x".repeat(40));
    expect(decryptMedia(encrypt(plain, key), aes).toString()).toBe(plain.toString());
    expect(() => decryptMedia(encrypt(plain, key), randomBytes(32).toString("base64"))).toThrow();
    expect(decryptMedia(Buffer.from("raw"))).toEqual(Buffer.from("raw"));
  });

  it("downloads from Tencent COS (YOS 1ecaa86: only allowing qq.com blocked every file), takes the filename from the header", async () => {
    const url = "https://ww-aibot-img-1.cos.ap-guangzhou.myqcloud.com/a";
    const { f } = fakeFetch({ [url]: () => new Response(new Uint8Array(encrypt(Buffer.from("PDF"), key)), { headers: { "content-disposition": "attachment; filename*=UTF-8''%E5%8F%91%E7%A5%A8.pdf" } }) });
    const got = await downloadMedia(url, aes, { fetch: f });
    expect(got.data.toString()).toBe("PDF");
    expect(got.filename).toBe("发票.pdf");
  });

  it("refuses non-WeCom hosts, plain http and redirects out of WeCom", async () => {
    const { f, calls } = fakeFetch({ "https://a.qq.com/x": () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }) });
    await expect(downloadMedia("https://evil.com/x", undefined, { fetch: f })).rejects.toThrow("不是企微的");
    await expect(downloadMedia("http://a.qq.com/x", undefined, { fetch: f })).rejects.toThrow("不是企微的");
    await expect(downloadMedia("https://a.qq.com/x", undefined, { fetch: f })).rejects.toThrow("不是企微的");
    expect(calls).toEqual(["https://a.qq.com/x"]);
    await expect(downloadMedia("https://notqq.com/x", undefined, { fetch: f })).rejects.toThrow("不是企微的");
  });

  it("caps the size, also when content-length is missing", async () => {
    const url = "https://a.qq.com/big";
    const { f } = fakeFetch({ [url]: () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(600)); c.enqueue(new Uint8Array(600)); c.close(); } })) });
    await expect(downloadMedia(url, undefined, { fetch: f, maxBytes: 1000 })).rejects.toThrow("太大");
    const { f: g } = fakeFetch({ [url]: () => new Response("x", { headers: { "content-length": "5000" } }) });
    await expect(downloadMedia(url, undefined, { fetch: g, maxBytes: 1000 })).rejects.toThrow("太大");
  });
});
