// 一条对话：历史 + 实时事件 → 你的消息、分身的回复（工具步骤折成一行）、审批卡、停下的原因。
import { ArrowUp, Check, ChevronRight, FileText, Globe, Image, Loader2, Menu, Mic, Paperclip, Plus, ShieldCheck, Sparkles, Square, Wrench, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { startRecording, MAX_SECONDS, type Recording } from "./audio.ts";
import { TOKEN, type Approval, type Ev, type Gateway, type Key } from "./gateway.ts";
import { Orb } from "./Orb.tsx";
import { btnMain, btnSoft, Card, cx, IconButton, short, when } from "./ui.tsx";

// 「开启每日总结」就是替主人说这句话：分身自己用定时任务设好（没有写死的总结流程）
const DAILY_SUMMARY = "请每天晚上 9 点（按我的时区）给我发一份当天的总结：今天聊了什么、办了什么、还有什么没办完。用你的定时任务设好，设好后告诉我。";

const TOOL_LABEL: Record<string, string> = {
  web_fetch: "看了网页",
  web_search: "搜了网页",
  memory_search: "翻了记忆",
  history_search: "翻了聊天记录",
  history_read: "翻了聊天记录",
  read: "看了文件",
  write: "写了文件",
  edit: "改了文件",
  bash: "跑了命令",
  routine: "设了定时任务",
  send: "发了消息",
  send_file: "发了文件",
  device: "用了设备",
};
const SOURCE_LABEL: Record<string, string> = { schedule: "定时任务", event: "外部事件", persona: "别的分身", approval: "审批", channel: "渠道" };
const STOP_LABEL: Record<string, string> = {
  budget: "今天的花费到上限了",
  max_steps: "这一轮步数到上限了",
  loop_detected: "在原地打转，停了",
  error: "出错了",
  aborted: "你让它停了",
  context_full: "对话太长了",
};

// 附件在消息里是一行「[图片 名字，已存到 路径]」（和渠道收到的附件一样）：显示成小卡片
const FILE_LINE = /^\[(图片|文件|语音|视频) (.+?)，已存到 (.+)\]$/gm;

type Step = { name: string; args: unknown };
type Block =
  | { k: string; kind: "user"; text: string }
  | { k: string; kind: "note"; text: string }
  | { k: string; kind: "assistant"; text: string; steps: Step[] }
  | { k: string; kind: "steps"; steps: Step[] }
  | { k: string; kind: "approval"; seq: number; name: string; args: unknown; reason: string; answer?: string };

// 回复里的链接新开一页（不离开控制台）
const mdComponents = { a: (p: ComponentProps<"a">) => <a {...p} target="_blank" rel="noopener noreferrer" /> };

const textOf = (content: any) => (Array.isArray(content) ? content.filter((c) => c.type === "text").map((c) => c.text).join("") : "");

/** 日志事件 → 对话里的一块块（不认识的不显示）。 */
function blocks(events: Ev[]): Block[] {
  const out: Block[] = [];
  const answers = new Map<number, string>();
  for (const e of events) if (e.type === "approval/answered") answers.set(e.requestSeq, e.choice);
  let steps: Step[] = [];
  for (const e of events) {
    const k = String(e.seq);
    if (e.type === "inbox/received") {
      if (e.source === "owner") out.push({ k, kind: "user", text: e.text });
      else out.push({ k, kind: "note", text: `${SOURCE_LABEL[e.source] ?? e.source}：${short(e.text, 300)}` });
    } else if (e.type === "tool/call") steps.push({ name: e.name, args: e.args });
    else if (e.type === "llm/response") {
      const t = textOf(e.message?.content);
      if (t) out.push({ k, kind: "assistant", text: t, steps }), (steps = []);
    } else if (e.type === "approval/requested") {
      if (steps.length) out.push({ k: `${k}s`, kind: "steps", steps }), (steps = []);
      out.push({ k, kind: "approval", seq: e.seq, name: e.name, args: e.args, reason: e.reason, answer: answers.get(e.seq) });
    } else if (e.type === "turn/end") {
      if (steps.length) out.push({ k: `${k}s`, kind: "steps", steps }), (steps = []);
      if (e.stop !== "done") out.push({ k, kind: "note", text: `这一轮停了：${STOP_LABEL[e.stop] ?? e.stop}${e.error ? `（${short(e.error, 200)}）` : ""}` });
    } else if (e.type === "context/compacted") out.push({ k, kind: "note", text: "前面的对话太长，压缩成了摘要" });
  }
  if (steps.length) out.push({ k: "live-steps", kind: "steps", steps });
  return out;
}

function Steps({ steps }: { steps: Step[] }) {
  const [open, setOpen] = useState(false);
  const labels = [...new Set(steps.map((s) => TOOL_LABEL[s.name] ?? `用了 ${s.name}`))];
  return (
    <div className="mb-2 text-[13px] text-[var(--fg-3)]">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-1 hover:text-[var(--fg-2)]">
        {steps.some((s) => s.name.startsWith("web_")) ? <Globe size={13} /> : <Wrench size={13} />}
        {labels.join(" · ")}
        <ChevronRight size={13} className={cx("transition", open && "rotate-90")} />
      </button>
      {open && (
        <div className="mt-1 space-y-1 border-l border-[var(--line)] pl-3">
          {steps.map((s, i) => (
            <div key={i} className="break-all font-mono text-[12px]">
              {s.name} {short(s.args, 300)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const ASK_TITLE: Record<string, string> = { write: "要写文件", edit: "要改文件", bash: "要跑命令", send: "要发消息", send_file: "要发文件", web_fetch: "要访问网页", routine: "要设定时任务" };
const ANSWER_LABEL: Record<string, string> = { once: "你同意了这一次", always: "你同意了，以后同类的不再问", deny: "你没同意", expired: "没等到回答，过期了", aborted: "这一轮停了，没用上" };

function ApprovalCard({ b, pending, gw }: { b: Extract<Block, { kind: "approval" }>; pending?: Approval; gw: Gateway }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const answer = async (choice: string) => {
    if (!pending) return;
    setBusy(true);
    try {
      await gw.call({ type: "answer", key: pending.key, seq: pending.seq, choice });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card tone={pending ? "warn" : undefined} icon={<ShieldCheck size={19} />} title={ASK_TITLE[b.name] ?? `要用「${b.name}」`} sub={b.reason}>
      <pre className="mb-3 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3 py-2 font-mono text-[12.5px] leading-relaxed text-[var(--fg-2)]">{short(b.args, 2000)}</pre>
      {pending ? (
        <div className="flex gap-2">
          <button disabled={busy} onClick={() => answer("once")} className={`${btnMain} flex-1`}>
            这次可以
          </button>
          <button disabled={busy} onClick={() => answer("always")} className={`${btnSoft} flex-1`}>
            以后都可以
          </button>
          <button disabled={busy} onClick={() => answer("deny")} className={`${btnSoft} flex-1`}>
            不行
          </button>
        </div>
      ) : (
        <div className="px-1 text-[12.5px] text-[var(--fg-2)]">{b.answer ? ANSWER_LABEL[b.answer] ?? b.answer : "没等到回答（过期了）"}</div>
      )}
      {err && <div className="px-1 pt-2 text-[12.5px] text-[#d64040]">{err}</div>}
    </Card>
  );
}

type Att = { id: number; name: string; line?: string; err?: string };
let attSeq = 0;
const authHeader = () => ({ authorization: `Bearer ${localStorage.getItem(TOKEN)}` });

async function postJson(path: string, body: Blob): Promise<any> {
  const r = await fetch(path, { method: "POST", headers: authHeader(), body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `出错了（${r.status}）`);
  return j;
}

function Composer({ persona, placeholder, busy, onSend, onStop }: { persona: string; placeholder: string; busy: boolean; onSend: (t: string) => Promise<boolean>; onStop: () => void }) {
  const [draft, setDraft] = useState("");
  const [atts, setAtts] = useState<Att[]>([]);
  const [rec, setRec] = useState<{ r: Recording; t0: number }>();
  const [secs, setSecs] = useState(0);
  const [hearing, setHearing] = useState(false);
  const [err, setErr] = useState("");
  const [drag, setDrag] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (el) (el.style.height = "auto"), (el.style.height = `${Math.min(el.scrollHeight, 180)}px`);
  }, [draft]);
  // 录音计时；到上限自动停
  useEffect(() => {
    if (!rec) return;
    const t = setInterval(() => {
      const s = Math.floor((Date.now() - rec.t0) / 1000);
      setSecs(s);
      if (s >= MAX_SECONDS) void finish();
    }, 250);
    return () => clearInterval(t);
  }, [rec]);
  // 离开这条对话时还在录：丢掉（只在卸载时；点「说完了」时 rec 变了不能算）
  const live = useRef<Recording>(undefined);
  live.current = rec?.r;
  useEffect(() => () => live.current?.cancel(), []);

  const upload = (files: FileList | File[]) => {
    for (const f of files) {
      const id = ++attSeq;
      setAtts((a) => [...a, { id, name: f.name || "粘贴的图片.png" }]);
      postJson(`/upload?persona=${encodeURIComponent(persona)}&name=${encodeURIComponent(f.name || "粘贴的图片.png")}`, f).then(
        (j) => setAtts((a) => a.map((x) => (x.id === id ? { ...x, line: j.line } : x))),
        (e) => setAtts((a) => a.map((x) => (x.id === id ? { ...x, err: (e as Error).message } : x))),
      );
    }
  };
  const record = async () => {
    setErr("");
    try {
      setRec({ r: await startRecording(), t0: Date.now() });
      setSecs(0);
    } catch (e) {
      setErr((e as Error).name === "NotAllowedError" ? "没有麦克风权限" : (e as Error).message);
    }
  };
  const stopping = useRef(false);
  const finish = async () => {
    if (!rec || stopping.current) return;
    stopping.current = true;
    const r = rec.r;
    setRec(undefined);
    setHearing(true);
    try {
      const { text } = await postJson("/transcribe", await r.stop());
      if (text) setDraft((d) => (d.trim() ? `${d.trimEnd()} ${text}` : text));
      else setErr("没听清，再说一次？");
      ta.current?.focus();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setHearing(false);
      stopping.current = false;
    }
  };
  const uploading = atts.some((a) => !a.line && !a.err);
  const ready = atts.filter((a) => a.line);
  const canSend = (draft.trim() || ready.length) && !uploading && !rec && !hearing;
  const send = async () => {
    if (!canSend) return;
    const t = [draft.trim(), ...ready.map((a) => a.line)].filter(Boolean).join("\n");
    const keep = { draft, atts };
    setDraft("");
    setAtts([]);
    if (!(await onSend(t))) setDraft(keep.draft), setAtts(keep.atts);
  };
  return (
    <div className="mx-auto w-full max-w-[760px] px-3 pb-[max(env(safe-area-inset-bottom),16px)] sm:px-4">
      {err && <div className="pb-2 text-center text-[12.5px] text-[#d64040]">{err}</div>}
      <div
        onDragOver={(e) => (e.preventDefault(), setDrag(true))}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          if (e.dataTransfer.files.length) upload(e.dataTransfer.files);
        }}
        className={cx("rounded-[26px] border bg-[var(--bg)] py-2 pl-2 pr-2 shadow-[0_2px_12px_rgba(0,0,0,0.05)] transition", drag ? "border-[var(--accent)]" : "border-[var(--line)]")}
      >
        {atts.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-2 pb-2 pt-1">
            {atts.map((a) => (
              <span key={a.id} className={cx("flex max-w-[240px] items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[12.5px]", a.err ? "border-[#f3c4c4] text-[#d64040]" : "border-[var(--line)] bg-[var(--surface)]")} title={a.err}>
                {a.line || a.err ? <Paperclip size={12} className="shrink-0" /> : <Loader2 size={12} className="shrink-0 animate-spin" />}
                <span className="truncate">{a.name}</span>
                {a.err && <span className="shrink-0">没传上</span>}
                <button aria-label="去掉" onClick={() => setAtts((x) => x.filter((y) => y.id !== a.id))} className="shrink-0 text-[var(--fg-3)] hover:text-[var(--fg)]">
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-end gap-1">
          <input ref={picker} type="file" multiple hidden onChange={(e) => (e.target.files && upload(e.target.files), (e.target.value = ""))} />
          <IconButton label="附件" onClick={() => picker.current?.click()}>
            <Plus size={19} />
          </IconButton>
          {rec ? (
            <div className="flex flex-1 items-center gap-2 py-1.5 text-[14px]">
              <span className="h-2 w-2 animate-pulse rounded-full bg-[#e5484d]" />
              在听… {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}
              <button onClick={() => (rec.r.cancel(), setRec(undefined))} className="ml-auto text-[13px] text-[var(--fg-2)] hover:text-[var(--fg)]">
                取消
              </button>
            </div>
          ) : (
            <textarea
              ref={ta}
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={(e) => {
                // Office 复制的一段字会同时带一张图：有文字就当文字粘
                const files = [...e.clipboardData.files];
                if (files.length && !e.clipboardData.types.includes("text/plain")) e.preventDefault(), upload(files);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) e.preventDefault(), void send();
              }}
              placeholder={hearing ? "在识别…" : placeholder}
              className="max-h-[180px] flex-1 resize-none bg-transparent px-1 py-1.5 text-[15px] outline-none placeholder:text-[var(--fg-3)]"
            />
          )}
          {rec ? (
            <button aria-label="说完了" title="说完了" onClick={() => void finish()} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#e5484d] text-white">
              <Check size={17} />
            </button>
          ) : hearing ? (
            <span className="flex h-8 w-8 items-center justify-center text-[var(--fg-2)]">
              <Loader2 size={17} className="animate-spin" />
            </span>
          ) : (
            <IconButton label="语音输入" onClick={() => void record()}>
              <Mic size={18} />
            </IconButton>
          )}
          {!rec &&
            (busy && !draft.trim() && !atts.length ? (
              <button aria-label="停下" title="停下" onClick={onStop} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--fg)] text-[var(--bg)]">
                <Square size={12} fill="currentColor" />
              </button>
            ) : (
              <button aria-label="发送" title="发送（Enter；换行 Shift+Enter）" disabled={!canSend} onClick={() => void send()} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--fg)] text-[var(--bg)] disabled:opacity-30">
                <ArrowUp size={17} />
              </button>
            ))}
        </div>
      </div>
    </div>
  );
}

export function Chat({ gw, epoch, tkey, title, intro, pending, readOnly, onMenu, onBusy }: { gw: Gateway; epoch: number; tkey: Key; title: string; intro?: string; pending: Approval[]; readOnly?: boolean; onMenu: () => void; onBusy: (busy: boolean) => void }) {
  const [events, setEvents] = useState<Ev[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [stream, setStream] = useState("");
  const [err, setErr] = useState("");
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setEvents([]);
    setLoaded(false);
    setStream("");
    setErr("");
    gw.call<Ev[]>({ type: "history", persona: tkey.persona, thread: tkey.thread, limit: 300 }).then(
      (xs) => (setEvents((live) => [...xs, ...live.filter((l) => !xs.some((x) => x.seq === l.seq))]), setLoaded(true)),
      (e) => (setErr(e.message), setLoaded(true)),
    );
    return gw.on((ev) => {
      if (!("key" in ev) || !ev.key || ev.key.persona !== tkey.persona || ev.key.thread !== tkey.thread) return;
      if (ev.type === "event") {
        setEvents((xs) => (xs.some((x) => x.seq === ev.event.seq) ? xs : [...xs, ev.event]));
        if (ev.event.type === "llm/response" || ev.event.type === "turn/end") setStream("");
      } else if (ev.type === "delta" && ev.delta.type === "text") setStream((s) => s + ev.delta.text);
    });
  }, [gw, epoch, tkey.persona, tkey.thread]);
  const list = useMemo(() => blocks(events), [events]);
  const busy = useMemo(() => {
    let b = false;
    for (const e of events) if (e.type === "turn/start") b = true;
    else if (e.type === "turn/end") b = false;
    return b;
  }, [events]);
  useEffect(() => void (loaded && onBusy(busy)), [busy, loaded]);
  useEffect(() => bottom.current?.scrollIntoView({ block: "end" }), [list.length, stream, loaded]);
  const mine = pending.filter((a) => a.key.persona === tkey.persona && a.key.thread === tkey.thread);
  const send = async (text: string) => {
    try {
      await gw.call({ type: "send", key: tkey, text });
      setErr("");
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };
  const lastTs = events.at(-1)?.ts;
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-3">
        <IconButton label="分身" onClick={onMenu} className="md:hidden">
          <Menu size={19} />
        </IconButton>
        <div className="flex-1" />
        <div className="flex min-w-0 items-center gap-2 rounded-full border border-[var(--line)] py-1 pl-1 pr-3 shadow-sm">
          <Orb id={tkey.persona} size={26} busy={busy} />
          <span className="truncate text-[14px] font-medium">{title}</span>
        </div>
        <div className="flex-1" />
        <span className="w-8 md:hidden" />
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[760px] flex-col gap-5 px-4 py-4">
          {loaded && list.length === 0 && !stream && (
            <div className="flex flex-col items-center gap-4 pt-[16vh] text-center">
              <Orb id={tkey.persona} size={96} />
              <div className="text-[22px] font-semibold tracking-tight">{title}</div>
              {intro && <div className="max-w-[400px] text-[14px] text-[var(--fg-2)]">{intro}</div>}
              {!readOnly && tkey.thread === "owner-dm" && (
                <button onClick={() => void send(DAILY_SUMMARY)} className="mt-2 flex items-center gap-1.5 rounded-full border border-[var(--line)] px-4 py-2 text-[13px] text-[var(--fg-2)] transition hover:bg-[var(--surface)]">
                  <Sparkles size={14} />
                  每天晚上 9 点给我发当天总结
                </button>
              )}
            </div>
          )}
          {lastTs && list.length > 0 && <div className="text-center text-[12px] text-[var(--fg-3)]">最近 {when(lastTs)}</div>}
          {list.map((b) => {
            if (b.kind === "user") {
              const files = [...b.text.matchAll(FILE_LINE)];
              const text = b.text.replace(FILE_LINE, "").trim();
              return (
                <div key={b.k} className="flex flex-col items-end gap-1.5">
                  {files.map((f, i) => (
                    <div key={i} title={f[3]} className="flex max-w-[82%] items-center gap-2 rounded-2xl border border-[var(--line)] px-3 py-2 text-[13.5px]">
                      {f[1] === "图片" ? <Image size={16} className="shrink-0 text-[var(--fg-2)]" /> : f[1] === "语音" ? <Mic size={16} className="shrink-0 text-[var(--fg-2)]" /> : <FileText size={16} className="shrink-0 text-[var(--fg-2)]" />}
                      <span className="truncate">{f[2]}</span>
                    </div>
                  ))}
                  {text && <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-3xl bg-[var(--surface-2)] px-4 py-2.5 text-[15px] leading-relaxed">{text}</div>}
                </div>
              );
            }
            if (b.kind === "note")
              return (
                <div key={b.k} className="text-center text-[12.5px] text-[var(--fg-3)]">
                  {b.text}
                </div>
              );
            if (b.kind === "steps") return <Steps key={b.k} steps={b.steps} />;
            if (b.kind === "approval") return <ApprovalCard key={b.k} b={b} gw={gw} pending={mine.find((a) => a.seq === b.seq)} />;
            return (
              <div key={b.k} className="max-w-[680px]">
                {b.steps.length > 0 && <Steps steps={b.steps} />}
                <div className="md break-words rounded-3xl bg-[var(--surface)] px-5 py-3.5">
                  <Markdown remarkPlugins={[remarkGfm]} components={mdComponents}>{b.text}</Markdown>
                </div>
              </div>
            );
          })}
          {stream && (
            <div className="md max-w-[680px] break-words rounded-3xl bg-[var(--surface)] px-5 py-3.5">
              <Markdown remarkPlugins={[remarkGfm]} components={mdComponents}>{stream}</Markdown>
            </div>
          )}
          {busy && !stream && (
            <div className="flex items-center gap-2 text-[13px] text-[var(--fg-3)]">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--accent)] opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--accent)]" />
              </span>
              {mine.length ? "等你批" : "在想…"}
            </div>
          )}
          {err && <div className="text-center text-[12.5px] text-[#d64040]">{err}</div>}
          <div ref={bottom} />
        </div>
      </div>
      {readOnly ? (
        <div className="pb-5 text-center text-[12.5px] text-[var(--fg-3)]">这是 {title} 在别处的对话，只能看</div>
      ) : (
        <Composer persona={tkey.persona} placeholder={`给${title}发消息`} busy={busy} onSend={send} onStop={() => void gw.call({ type: "abort", key: tkey }).catch(() => {})} />
      )}
    </main>
  );
}
