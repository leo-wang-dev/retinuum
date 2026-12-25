/**
 * 控制台的附件和语音输入（只给主人的令牌）。
 *
 * POST /upload?persona=<分身>&name=<文件名>   请求体是文件本身（≤ 25MB）
 *   存到这个分身和主人私聊的工作目录 files/ 下（和渠道收到的附件放一处），回 { line }：
 *   「[图片 x.png，已存到 /…/files/…]」——控制台把这行接在消息后面发出去，分身用读文件的工具自己看。
 * POST /transcribe   请求体是录音（16k 单声道 WAV，≤ 10MB），回 { text }：识别出的字，控制台填进输入框，主人看过再发。
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { extname, join } from "node:path";
import { attachmentLine } from "@retinuum/channel";
import { threadWorkDir } from "@retinuum/core";
import type { Route } from "@retinuum/home";

export type Transcribe = (wav: Buffer) => Promise<string>;

const KIND: [RegExp, string][] = [
  [/^\.(png|jpe?g|gif|webp|heic|bmp|svg)$/i, "图片"],
  [/^\.(mp3|m4a|wav|aac|ogg|opus|amr|flac|webm)$/i, "语音"],
  [/^\.(mp4|mov|m4v|avi|mkv)$/i, "视频"],
];
const kindOf = (name: string) => KIND.find(([re]) => re.test(extname(name)))?.[1] ?? "文件";
const safeName = (s: string) => s.replace(/[^\w.\u4e00-\u9fff-]/g, "_").replace(/^\.+/, "_").slice(0, 80) || "file";

/** 百炼的语音识别（OpenAI 兼容接口，录音以 data URL 内联）。 */
export function bailianTranscriber(apiKey: string, model = "qwen3-asr-flash"): Transcribe {
  return async (wav) => {
    const res = await fetch("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: `data:audio/wav;base64,${wav.toString("base64")}` } }] }] }),
      signal: AbortSignal.timeout(60_000),
    });
    const j = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
    if (!res.ok) throw new Error(`语音识别没成：${j.error?.message ?? res.status}`);
    return (j.choices?.[0]?.message?.content ?? "").trim();
  };
}

export function uploadRoute(data: string, o: { transcribe?: Transcribe } = {}): Route {
  return async (ctx) => {
    const p = ctx.url.pathname;
    if ((p !== "/upload" && p !== "/transcribe") || ctx.req.method !== "POST") return false;
    const c = ctx.auth();
    if (!c || c.role !== "owner") return ctx.json(401, { error: "要主人的令牌" }), true;
    if (p === "/transcribe") {
      if (!o.transcribe) return ctx.json(501, { error: "网关没配语音识别（要 DASHSCOPE_API_KEY）" }), true;
      let wav: Buffer;
      try {
        wav = await ctx.body(10 << 20);
      } catch {
        return true; // 太大，已经回了 413
      }
      try {
        return ctx.json(200, { text: await o.transcribe(wav) }), true;
      } catch (e) {
        return ctx.json(502, { error: e instanceof Error ? e.message : String(e) }), true;
      }
    }
    const persona = ctx.url.searchParams.get("persona") ?? "";
    const name = ctx.url.searchParams.get("name") ?? "file";
    if (!ctx.home.personas().some((x) => x.id === persona)) return ctx.json(400, { error: `没有分身 ${persona}` }), true;
    let body: Buffer;
    try {
      body = await ctx.body(25 << 20);
    } catch {
      return true;
    }
    const base = threadWorkDir(join(data, "work"), ctx.home.ownerDm(persona));
    const dir = join(base, "files");
    mkdirSync(dir, { recursive: true });
    // files/ 在分身能写的地方：被换成指向别处的链接就不写（否则能写到工作目录外面）
    if (realpathSync(dir) !== join(realpathSync(base), "files")) return ctx.json(500, { error: "附件目录不对" }), true;
    const dest = join(dir, `${Date.now()}-${randomBytes(3).toString("hex")}-${safeName(name)}`);
    writeFileSync(dest, body, { flag: "wx" });
    return ctx.json(200, { line: attachmentLine(kindOf(name), name, dest) }), true;
  };
}
