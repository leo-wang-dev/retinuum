import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ThreadKey } from "@retinuum/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPrivateAddress, webFetchTool, webSearchTool } from "../src/index.ts";

const key: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const ctx = { cwd: "/", signal: new AbortController().signal, key };
const text = (o: { content: { type: string; text?: string }[] }) => o.content.map((c) => c.text ?? "").join("");

let server: Server;
let base = "";
let port = 0;
const seen: { url?: string; host?: string; method?: string; auth?: string; body?: string }[] = []; // 本地服务器收到的请求
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ url: req.url, host: req.headers.host, method: req.method, auth: req.headers.authorization, body });
    if (req.url === "/api") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization ?? null, body }));
    }
    if (req.url?.startsWith("/hop")) {
      // /hop?to=<地址>&code=307
      const u = new URL(req.url, "http://x");
      res.statusCode = Number(u.searchParams.get("code"));
      res.setHeader("location", u.searchParams.get("to")!);
      return res.end();
    }
    if (req.url === "/article") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<html><head><title>测试文章</title><script>var secret = 1;</script></head><body>
        <nav>导航 菜单 登录</nav>
        <article><h1>测试文章</h1><p>第一段正文，讲的是<b>收件箱</b>的设计。</p><p>第二段正文，<a href="/x">链接</a>。</p>
        <p>${"填充内容让 Readability 认为这是正文。".repeat(20)}</p></article>
        <footer>版权所有</footer></body></html>`);
    } else if (req.url === "/long") {
      res.setHeader("content-type", "text/plain");
      res.end("长".repeat(50_000));
    } else if (req.url === "/json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    } else if (req.url === "/pdf") {
      res.setHeader("content-type", "application/pdf");
      res.end("%PDF-1.4 binary");
    } else if (req.url === "/redirect") {
      res.statusCode = 302;
      res.setHeader("location", "http://169.254.169.254/latest/meta-data/");
      res.end();
    } else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => server.close());

describe("web_fetch", () => {
  const open = webFetchTool({ allowHosts: ["127.0.0.1"] });

  it("is marked external; a GET is idempotent and not outbound, a request with a body or another method is the opposite", () => {
    expect(open.external).toBe(true);
    const idem = open.idempotent as (a: object) => boolean;
    const out = open.outbound as (a: object) => boolean;
    expect([idem({ url: "x" }), out({ url: "x" })]).toEqual([true, false]);
    expect([idem({ url: "x", body: "{}" }), out({ url: "x", body: "{}" })]).toEqual([false, true]);
    expect([idem({ url: "x", method: "DELETE" }), out({ url: "x", method: "DELETE" })]).toEqual([false, true]);
  });

  it("calls an API: method, headers and body go out as given (body alone means POST)", async () => {
    const r = JSON.parse(/\{.*\}/s.exec(text(await open.execute({ url: `${base}/api`, headers: { authorization: "Bearer t1" }, body: '{"a":1}' }, ctx)))![0]);
    expect(r).toEqual({ method: "POST", auth: "Bearer t1", body: '{"a":1}' });
    const d = JSON.parse(/\{.*\}/s.exec(text(await open.execute({ url: `${base}/api`, method: "DELETE" }, ctx)))![0]);
    expect(d).toMatchObject({ method: "DELETE", auth: null });
  });

  it("a redirect to another site drops the headers and body (they may carry secrets); same site 307 keeps them", async () => {
    const other = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization ?? null, body }));
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    try {
      const away = JSON.parse(/\{.*\}/s.exec(text(await open.execute({ url: `${base}/hop?code=307&to=${encodeURIComponent(`${otherBase}/x`)}`, headers: { authorization: "Bearer secret" }, body: "secret-body" }, ctx)))![0]);
      expect(away).toEqual({ method: "GET", auth: null, body: "" });
      const same = JSON.parse(/\{.*\}/s.exec(text(await open.execute({ url: `${base}/hop?code=307&to=/api`, headers: { authorization: "Bearer t2" }, body: "b" }, ctx)))![0]);
      expect(same).toEqual({ method: "POST", auth: "Bearer t2", body: "b" });
      const see = JSON.parse(/\{.*\}/s.exec(text(await open.execute({ url: `${base}/hop?code=303&to=/api`, headers: { authorization: "Bearer t3" }, body: "b" }, ctx)))![0]);
      expect(see).toEqual({ method: "GET", auth: "Bearer t3", body: "" });
    } finally {
      other.close();
    }
  });

  it("turns an article into markdown without scripts or chrome", async () => {
    const t = text(await open.execute({ url: `${base}/article` }, ctx));
    expect(t).toContain("测试文章");
    expect(t).toContain("**收件箱**");
    expect(t).toContain("[链接]");
    expect(t).not.toContain("secret");
  });

  it("caps long pages and tells how to read on", async () => {
    const t = text(await open.execute({ url: `${base}/long` }, ctx));
    expect(t.length).toBeLessThan(21_000);
    expect(t).toContain("offset=20000");
    const rest = text(await open.execute({ url: `${base}/long`, offset: 40_000 }, ctx));
    expect(rest).toContain("长".repeat(100));
    expect(rest).not.toContain("offset=");
  });

  it("returns non-html text as is and reports http errors", async () => {
    expect(text(await open.execute({ url: `${base}/json` }, ctx))).toContain('"ok":true');
    const r = await open.execute({ url: `${base}/missing` }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("404");
  });

  it("blocks private and local addresses by default, including via redirects", async () => {
    const strict = webFetchTool();
    const local = await strict.execute({ url: `${base}/article` }, ctx);
    expect(local.isError).toBe(true);
    expect(text(local)).toContain("内网");
    const hop = await open.execute({ url: `${base}/redirect` }, ctx);
    expect(hop.isError).toBe(true); // 跳到云元数据地址：放行本地测试服务器，但跳转目标照样检查
    expect(text(hop)).toContain("169.254.169.254");
    expect((await strict.execute({ url: "file:///etc/passwd" }, ctx)).isError).toBe(true);
  });

  it("DNS rebinding: connects to the address it checked, never resolves again (and keeps the Host header)", async () => {
    // 第一次解析给公网地址，之后都给 127.0.0.1：先查后连的写法会在连接时连到本地服务器
    let calls = 0;
    const rebinding = async () => (calls++ === 0 ? ["192.0.2.1"] : ["127.0.0.1"]);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 300); // 192.0.2.1 是文档网段，连不上；等一会儿就放弃
    seen.length = 0;
    const r = await webFetchTool({ lookup: rebinding }).execute({ url: `http://rebind.test:${port}/article` }, { ...ctx, signal: abort.signal });
    expect(r.isError).toBe(true);
    expect(seen).toEqual([]); // 没到本地服务器
    expect(calls).toBe(1);

    // 连接用的就是这个解析器的结果：解析成内网直接拒；放行的主机照常连，Host 还是原来的名字
    const local = async () => ["127.0.0.1"];
    const blocked = await webFetchTool({ lookup: local }).execute({ url: `http://rebind.test:${port}/article` }, ctx);
    expect(text(blocked)).toContain("127.0.0.1");
    expect(seen).toEqual([]);
    const allowed = await webFetchTool({ lookup: local, allowHosts: ["rebind.test"] }).execute({ url: `http://rebind.test:${port}/json` }, ctx);
    expect(text(allowed)).toContain('"ok":true');
    expect(seen).toMatchObject([{ url: "/json", host: `rebind.test:${port}` }]);
  });

  it("recognizes private addresses", () => {
    for (const a of ["::ffff:7f00:1", "::ffff:a9fe:a9fe", "::7f00:1", "64:ff9b::7f00:1", "fec0::1", "198.18.0.1", "fe80::1%en0", "::ffff:0:7f00:1", "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "100.64.0.1"])
      expect(isPrivateAddress(a), a).toBe(true);
    for (const a of ["8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700::1111"]) expect(isPrivateAddress(a), a).toBe(false);
  });
});

describe("web_search", () => {
  it("calls Tavily and formats results", async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      sent = { url, init };
      return new Response(
        JSON.stringify({ answer: "简短答案", results: [{ title: "标题一", url: "https://a.example/1", content: "摘要一" }, { title: "标题二", url: "https://b.example/2", content: "摘要二" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const tool = webSearchTool({ apiKey: "tvly-test", fetch: fakeFetch });
    expect(tool.external).toBe(true);
    const t = text(await tool.execute({ query: "收件箱 设计", maxResults: 2 }, ctx));
    expect(sent!.url).toBe("https://api.tavily.com/search");
    expect((sent!.init.headers as Record<string, string>).Authorization).toBe("Bearer tvly-test");
    expect(JSON.parse(String(sent!.init.body))).toMatchObject({ query: "收件箱 设计", max_results: 2 });
    expect(t).toContain("1. 标题一");
    expect(t).toContain("https://b.example/2");
    expect(t).toContain("摘要二");
  });

  it("explains a missing key or an API error", async () => {
    expect(text(await webSearchTool({ apiKey: "" }).execute({ query: "x" }, ctx))).toContain("TAVILY_API_KEY");
    const failing = (async () => new Response("bad key", { status: 401 })) as unknown as typeof fetch;
    const r = await webSearchTool({ apiKey: "k", fetch: failing }).execute({ query: "x" }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("401");
  });

  it("checks the profile's domains on every hop and refuses binary content", async () => {
    const strict = { ...ctx, domains: ["example.com"] };
    const r = await webFetchTool({ allowHosts: ["127.0.0.1"] }).execute({ url: `${base}/article` }, strict);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("不在允许的域名");
    const bin = await webFetchTool({ allowHosts: ["127.0.0.1"] }).execute({ url: `${base}/pdf` }, ctx);
    expect(bin.isError).toBe(true);
    expect(text(bin)).toContain("application/pdf");
  });
});

describe("web_fetch through an HTTP proxy (Clash fake-ip machines)", () => {
  it("a fake-ip answer (198.18/15) goes through the proxy; a real internal answer is still refused", async () => {
    const net = await import("node:net");
    const site = createServer((_q, s) => s.end("hello via proxy"));
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const sitePort = (site.address() as AddressInfo).port;
    const seen: string[] = [];
    // 最小的 CONNECT 代理：不管请求哪个主机，都接到本机的 site（假装是代理替我们连了外网）
    const proxy = createServer();
    proxy.on("connect", (req, sock, head) => {
      seen.push(req.url ?? "");
      const up = net.connect(sitePort, "127.0.0.1", () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const addrs: Record<string, string[]> = { "news.example": ["198.18.3.7"], "intranet.example": ["10.1.2.3"] };
    const tool = webFetchTool({ proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, lookup: async (h) => addrs[h] ?? [] });
    const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");
    const okRes = await tool.execute({ url: "http://news.example/a" }, ctx);
    expect(text(okRes)).toContain("hello via proxy");
    expect(seen[0]).toBe("news.example:80");
    const bad = await tool.execute({ url: "http://intranet.example/" }, ctx);
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("内网");
    expect((await tool.execute({ url: "http://127.0.0.1:1/" }, ctx)).isError).toBe(true);
    expect(seen).toHaveLength(1);
    // 不走代理时假 IP 照旧拒
    expect((await webFetchTool({ proxy: "", lookup: async (h) => addrs[h] ?? [] }).execute({ url: "http://news.example/a" }, ctx)).isError).toBe(true);
    proxy.close();
    site.close();
  });
});
