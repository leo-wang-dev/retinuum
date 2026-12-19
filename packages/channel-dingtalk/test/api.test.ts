import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDingTalkApi, DingTalkError, trustedWebhook } from "../src/api.ts";

type Req = { url: string; method: string; body: any; headers: Record<string, string> };
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function fakeFetch(handler: (r: Req) => Response | Promise<Response>) {
  const reqs: Req[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    const form = init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `<blob ${(v as File).name}>`])) : undefined;
    const r: Req = { url: String(url), method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : form, headers: (init.headers ?? {}) as Record<string, string> };
    reqs.push(r);
    return handler(r);
  }) as unknown as typeof fetch;
  return { f, reqs };
}
let tokens = 0;
const tokenOk = (r: Req) => (r.url.endsWith("/v1.0/oauth2/accessToken") ? json({ accessToken: `t${++tokens}`, expireIn: 7200 }) : undefined);
const opts = { clientId: "ding_app", clientSecret: "s", robotCode: "ding_robot" };

describe("dingtalk api", () => {
  it("caches the access token, and refreshes it once when DingTalk answers 401", async () => {
    let failOnce = true;
    const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (failOnce ? ((failOnce = false), json({ code: "InvalidAuthentication", message: "token expired" }, 401)) : json({ processQueryKey: "k" })));
    const api = createDingTalkApi({ ...opts, fetch: f });
    await api.sendToUser("staff1", "hi");
    await api.sendToUser("staff1", "again");
    expect(reqs.filter((r) => r.url.includes("oauth2"))).toHaveLength(2);
    expect(reqs[0]!.body).toEqual({ appKey: "ding_app", appSecret: "s" });
    expect(reqs.at(-1)!.headers["x-acs-dingtalk-access-token"]).toBe(reqs[3]!.headers["x-acs-dingtalk-access-token"]);
  });

  it("owner DM and group sends use the robot OpenAPI with markdown; group replies can @ the asker", async () => {
    const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? json({ processQueryKey: "k" }));
    const api = createDingTalkApi({ ...opts, fetch: f });
    await api.sendToUser("staff1", "**明天**晴\n第二行");
    const dm = reqs.at(-1)!;
    expect(dm.url).toBe("https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend");
    expect(dm.body).toMatchObject({ robotCode: "ding_robot", userIds: ["staff1"], msgKey: "sampleMarkdown" });
    expect(JSON.parse(dm.body.msgParam)).toEqual({ title: "明天晴", text: "**明天**晴\n第二行" });
    await api.sendToGroup("cidX+/==", "好", ["staff2"]);
    const g = reqs.at(-1)!;
    expect(g.url).toBe("https://api.dingtalk.com/v1.0/robot/groupMessages/send");
    expect(g.body).toMatchObject({ robotCode: "ding_robot", openConversationId: "cidX+/==", msgKey: "sampleMarkdown" });
    expect(JSON.parse(g.body.msgParam).at).toEqual({ atUserIds: ["staff2"] });
  });

  it("a DM batchSend that answers 200 but lists the user as invalid or flow-controlled is a rejection", async () => {
    const { f } = fakeFetch((r) => tokenOk(r) ?? json({ processQueryKey: "k", invalidStaffIdList: ["staff1"] }));
    const api = createDingTalkApi({ ...opts, fetch: f });
    await expect(api.sendToUser("staff1", "hi")).rejects.toBeInstanceOf(DingTalkError);
  });

  it("sessionWebhook replies: errcode != 0 is a DingTalk rejection; a 5xx page or network error is not (it may have gone out)", async () => {
    const hook = "https://oapi.dingtalk.com/robot/sendBySession?session=abc";
    const { f, reqs } = fakeFetch((r) => (r.body.markdown.text === "expired" ? json({ errcode: 300001, errmsg: "session expired" }) : r.body.markdown.text === "502" ? new Response("<html>502</html>", { status: 502 }) : json({ errcode: 0, errmsg: "ok" })));
    const api = createDingTalkApi({ ...opts, fetch: f });
    await api.replyWebhook(hook, "好", ["staff2"]);
    expect(reqs[0]!.body).toEqual({ msgtype: "markdown", markdown: { title: "好", text: "好" }, at: { atUserIds: ["staff2"], isAtAll: false } });
    expect(reqs[0]!.headers["x-acs-dingtalk-access-token"]).toBeUndefined(); // webhook 自带会话凭据，不带令牌
    await expect(api.replyWebhook(hook, "expired")).rejects.toBeInstanceOf(DingTalkError);
    const err = await api.replyWebhook(hook, "502").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DingTalkError);
  });

  it("only trusts sessionWebhooks on https *.dingtalk.com, no credentials, no odd port (YOS 3095dbd, SSRF)", () => {
    expect(trustedWebhook("https://oapi.dingtalk.com/robot/sendBySession?session=x")).toBe("https://oapi.dingtalk.com/robot/sendBySession?session=x");
    for (const bad of ["http://oapi.dingtalk.com/robot", "https://evil.example.com/x", "https://dingtalk.com.evil.com/x", "https://u:p@oapi.dingtalk.com/x", "https://oapi.dingtalk.com:8443/x", "not a url", undefined])
      expect(trustedWebhook(bad)).toBeUndefined();
  });

  it("downloads an attachment from DingTalk's http OSS url (YOS 5abacab, a62934a), with no token sent to it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-dt-dl-"));
    const oss = "http://lippi-space-zjk.oss-cn-zhangjiakou.aliyuncs.com/file.png?sig=1";
    const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (r.url.endsWith("/messageFiles/download") ? json({ downloadUrl: oss }) : new Response(new Uint8Array(2000), { headers: { "content-type": "image/png" } })));
    const api = createDingTalkApi({ ...opts, fetch: f });
    await api.download("dc1", join(dir, "a.png"));
    expect((await stat(join(dir, "a.png"))).size).toBe(2000);
    expect(reqs.find((r) => r.url.endsWith("/messageFiles/download"))!.body).toEqual({ downloadCode: "dc1", robotCode: "ding_robot" });
    expect(reqs.at(-1)!.url).toBe(oss);
    expect(reqs.at(-1)!.headers["x-acs-dingtalk-access-token"]).toBeUndefined();
  });

  it("refuses download urls outside DingTalk (another bucket in the same region, a redirect out), and files over the limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-dt-dl-"));
    let url = "";
    const { f } = fakeFetch((r) => {
      if (tokenOk(r)) return tokenOk(r)!;
      if (r.url.endsWith("/messageFiles/download")) return json({ downloadUrl: url });
      if (r.url.includes("redirect")) return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
      return new Response(new Uint8Array(2000), { headers: { "content-type": "application/octet-stream" } });
    });
    const api = createDingTalkApi({ ...opts, fetch: f });
    url = "http://someone-else.oss-cn-zhangjiakou.aliyuncs.com/x";
    await expect(api.download("dc", join(dir, "a"))).rejects.toThrow("someone-else");
    url = "https://down.dingtalk.com/redirect";
    await expect(api.download("dc", join(dir, "b"))).rejects.toThrow("169.254.169.254");
    url = "https://down.dingtalk.com/file";
    await expect(api.download("dc", join(dir, "c"), 1000)).rejects.toThrow("太大");
    await expect(readFile(join(dir, "c"))).rejects.toThrow();
  });

  describe("sendFile", () => {
    const UPLOAD = "https://oapi.dingtalk.com/media/upload";
    const files = async () => {
      const dir = await mkdtemp(join(tmpdir(), "rt-dt-up-"));
      await writeFile(join(dir, "图.PNG"), "png");
      await writeFile(join(dir, "报告.pdf"), "pdf");
      return dir;
    };

    it("uploads a picture as image and sends sampleImageMsg to the group; other files upload as file and go as sampleFile by DM", async () => {
      const dir = await files();
      const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (r.url.startsWith(UPLOAD) ? json({ errcode: 0, errmsg: "ok", media_id: r.url.includes("type=image") ? "@img" : "@file" }) : json({ processQueryKey: "k" })));
      const api = createDingTalkApi({ ...opts, fetch: f });
      await api.sendFile({ group: "cidX+/==" }, join(dir, "图.PNG"));
      await api.sendFile({ user: "staff1" }, join(dir, "报告.pdf"));
      const up = reqs.filter((r) => r.url.startsWith(UPLOAD));
      expect(up.map((r) => new URL(r.url).searchParams.get("type"))).toEqual(["image", "file"]);
      expect(new URL(up[0]!.url).searchParams.get("access_token")).toMatch(/^t\d+$/);
      expect(up[1]!.body).toEqual({ media: "<blob 报告.pdf>" });
      const sends = reqs.filter((r) => r.url.startsWith("https://api.dingtalk.com/v1.0/robot/"));
      expect(sends[0]!.url).toBe("https://api.dingtalk.com/v1.0/robot/groupMessages/send");
      expect(sends[0]!.body).toMatchObject({ robotCode: "ding_robot", openConversationId: "cidX+/==", msgKey: "sampleImageMsg" });
      expect(JSON.parse(sends[0]!.body.msgParam)).toEqual({ photoURL: "@img" });
      expect(sends[1]!.url).toBe("https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend");
      expect(sends[1]!.body).toMatchObject({ robotCode: "ding_robot", userIds: ["staff1"], msgKey: "sampleFile" });
      expect(JSON.parse(sends[1]!.body.msgParam)).toEqual({ mediaId: "@file", fileName: "报告.pdf", fileType: "pdf" });
    });

    it("an expired token on upload is refreshed once; an upload errcode is a DingTalk rejection; an unreadable upload answer is not", async () => {
      const dir = await files();
      let n = 0;
      let mode = "expire";
      const { f, reqs } = fakeFetch((r) => {
        if (tokenOk(r)) return tokenOk(r)!;
        if (!r.url.startsWith(UPLOAD)) return json({ processQueryKey: "k" });
        if (mode === "expire") return ++n === 1 ? json({ errcode: 40014, errmsg: "不合法的access_token" }) : json({ errcode: 0, media_id: "@f" });
        if (mode === "reject") return json({ errcode: 40004, errmsg: "不合法的媒体文件类型" });
        return new Response("<html>502</html>", { status: 502 });
      });
      const api = createDingTalkApi({ ...opts, fetch: f });
      await api.sendFile({ user: "staff1" }, join(dir, "报告.pdf"));
      expect(reqs.filter((r) => r.url.includes("oauth2"))).toHaveLength(2);
      expect(reqs.filter((r) => r.url.startsWith(UPLOAD))).toHaveLength(2);
      mode = "reject";
      const rej = await api.sendFile({ user: "staff1" }, join(dir, "报告.pdf")).catch((e) => e);
      expect(rej).toBeInstanceOf(DingTalkError);
      expect(rej.message).toContain("报告.pdf");
      mode = "502";
      const amb = await api.sendFile({ user: "staff1" }, join(dir, "报告.pdf")).catch((e) => e);
      expect(amb).toBeInstanceOf(Error);
      expect(amb).not.toBeInstanceOf(DingTalkError);
    });

    it("a DM file send that lists the user as invalid is a rejection; files over 20MB are refused before uploading", async () => {
      const dir = await files();
      const { truncate } = await import("node:fs/promises");
      await writeFile(join(dir, "big.zip"), "");
      await truncate(join(dir, "big.zip"), 20 * 1024 * 1024 + 1);
      const { f, reqs } = fakeFetch((r) => tokenOk(r) ?? (r.url.startsWith(UPLOAD) ? json({ errcode: 0, media_id: "@f" }) : json({ processQueryKey: "k", flowControlledStaffIdList: ["staff1"] })));
      const api = createDingTalkApi({ ...opts, fetch: f });
      await expect(api.sendFile({ user: "staff1" }, join(dir, "报告.pdf"))).rejects.toBeInstanceOf(DingTalkError);
      const before = reqs.length;
      await expect(api.sendFile({ group: "cid" }, join(dir, "big.zip"))).rejects.toThrow("20MB");
      expect(reqs.length).toBe(before);
    });
  });

  it("rate limited (429 QpsLimit, webhook 410100): waits and tries again; gives up after 3 retries with a plain error (no switching routes)", async () => {
    let limited = 2;
    let hookLimited = 1;
    const { f, reqs } = fakeFetch((r) =>
      tokenOk(r) ??
      (r.url.includes("sendBySession")
        ? hookLimited-- > 0
          ? json({ errcode: 410100, errmsg: "send too fast" })
          : json({ errcode: 0 })
        : r.body?.openConversationId === "cidStuck"
          ? json({ code: "Forbidden.AccessDenied.QpsLimitForApi", message: "qps" }, 429)
          : limited-- > 0
            ? new Response(JSON.stringify({ code: "Forbidden.AccessDenied.QpsLimitForAppkeyAndApi" }), { status: 429, headers: { "retry-after": "0" } })
            : json({ processQueryKey: "k" })),
    );
    const api = createDingTalkApi({ ...opts, fetch: f, retryBaseMs: 1 });
    await api.sendToGroup("cid1", "hi");
    expect(reqs.filter((r) => r.url.includes("groupMessages"))).toHaveLength(3);
    await api.replyWebhook("https://oapi.dingtalk.com/robot/sendBySession?session=s", "hi");
    expect(reqs.filter((r) => r.url.includes("sendBySession"))).toHaveLength(2);
    const err = await api.sendToGroup("cidStuck", "hi").catch((e) => e);
    expect(err).not.toBeInstanceOf(DingTalkError);
    expect(err.message).toContain("限流");
    expect(reqs.filter((r) => r.body?.openConversationId === "cidStuck")).toHaveLength(4);
  });
});
