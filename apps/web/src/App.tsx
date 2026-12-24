// 主人界面：左边分身，右边对话；设置在弹窗里。手机上左栏收成抽屉。
import { ChevronRight, PanelLeftClose, PanelLeftOpen, Plug, Settings as Cog, SquarePen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Chat } from "./Chat.tsx";
import { connect, nameOf, namesOf, pair, PROTOCOL, TOKEN, type Approval, type ConnState, type Gateway, type Key, type Ready } from "./gateway.ts";
import { Orb } from "./Orb.tsx";
import { Settings, type Tab } from "./Settings.tsx";
import { btnMain, cx, IconButton, input, short, when } from "./ui.tsx";

type Persona = Ready["personas"][number];
type ThreadInfo = { persona: string; thread: string; updated: string };
const DM = "owner-dm";

function Login({ error }: { error?: string }) {
  const [t, setT] = useState("");
  const [err, setErr] = useState(error ?? "");
  return (
    <div className="flex h-full items-center justify-center p-6">
      <form
        className="flex w-full max-w-[360px] flex-col items-center gap-5 text-center"
        onSubmit={async (e) => {
          e.preventDefault();
          const v = t.trim();
          const code = /\/pair#(.+)$/.exec(v)?.[1];
          // 贴的是配对链接：拿码换令牌；换不成就留在这页，不把链接当令牌存
          if (code) {
            const bad = await pair(code);
            if (bad) return setErr(bad);
          } else localStorage.setItem(TOKEN, v);
          location.replace("/");
        }}
      >
        <Orb id="main" size={72} />
        <div>
          <div className="text-[22px] font-semibold tracking-tight">Retinuum</div>
          <div className="mt-1.5 text-[13px] leading-relaxed text-[var(--fg-2)]">
            贴配对链接：已登录设备上「设置 → 设备」生成，或运行 <code className="font-mono">pnpm gateway pair --name 这台设备</code>
          </div>
        </div>
        {err && <div className="text-[13px] text-[#d64040]">{err}</div>}
        <input className={input} type="password" value={t} onChange={(e) => setT(e.target.value)} placeholder="配对链接或令牌" autoFocus />
        <button className={`${btnMain} w-full`} disabled={!t.trim()}>
          进入
        </button>
      </form>
    </div>
  );
}

function Sidebar(props: {
  personas: Persona[];
  active: Key;
  previews: Record<string, { text: string; ts?: string }>;
  unread: Record<string, number>;
  busy: Record<string, boolean>;
  pending: Approval[];
  threads: ThreadInfo[];
  offline?: boolean;
  onPick: (k: Key) => void;
  onSettings: (t: Tab) => void;
  onCollapse?: () => void;
}) {
  const { personas, active, previews, unread, busy, pending, threads, onPick, onSettings } = props;
  const names = namesOf(personas);
  return (
    <aside className="flex h-full w-[284px] shrink-0 flex-col border-r border-[var(--line)] bg-[var(--sidebar)]">
      <div className="flex items-center gap-1 px-3 pb-2 pt-3">
        {props.onCollapse && (
          <IconButton label="收起" onClick={props.onCollapse}>
            <PanelLeftClose size={17} />
          </IconButton>
        )}
        <div className="flex-1 px-1 text-[12.5px] text-[var(--fg-3)]">{props.offline ? "断线重连中…" : ""}</div>
        <IconButton label="新建分身" onClick={() => onSettings("new-persona")}>
          <SquarePen size={17} />
        </IconButton>
      </div>
      <nav className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
        {personas.map((p) => {
          const on = active.persona === p.id;
          const waits = pending.filter((a) => a.key.persona === p.id).length;
          const pv = previews[p.id];
          const listed = threads.filter((t) => t.persona === p.id && t.thread !== DM);
          const waiting = [...new Set(pending.filter((a) => a.key.persona === p.id && a.key.thread !== DM).map((a) => a.key.thread))];
          const others = [...waiting.map((thread) => listed.find((t) => t.thread === thread) ?? { persona: p.id, thread, updated: "" }), ...listed.filter((t) => !waiting.includes(t.thread)).slice(0, Math.max(0, 8 - waiting.length))];
          const target = pending.some((a) => a.key.persona === p.id && a.key.thread === DM) || !waiting.length ? DM : waiting[0]!;
          const badge = waits || unread[p.id];
          return (
            <div key={p.id}>
              <button onClick={() => onPick({ persona: p.id, thread: on ? DM : target })} className={cx("flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition", on && active.thread === DM ? "bg-[var(--surface-2)]" : "hover:bg-[var(--surface)]")}>
                <Orb id={p.id} size={38} busy={busy[p.id]} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[14px] font-medium">{names[p.id]}</span>
                    {pv?.ts && <span className="shrink-0 text-[11px] text-[var(--fg-3)]">{when(pv.ts)}</span>}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[12.5px] text-[var(--fg-2)]">{waits ? "有事等你批" : busy[p.id] ? "在干活…" : pv?.text ? short(pv.text.replace(/\s+/g, " "), 60) : "还没聊过"}</span>
                    {badge ? <span className={cx("ml-auto flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[11px] font-medium text-white", waits ? "bg-[#e5872b]" : "bg-[var(--accent)]")}>{badge}</span> : null}
                  </div>
                </div>
              </button>
              {on && others.length > 0 && (
                <div className="mb-1 ml-[52px] mt-0.5 space-y-0.5">
                  {others.slice(0, 8).map((t) => (
                    <button key={t.thread} onClick={() => onPick({ persona: p.id, thread: t.thread })} className={cx("flex w-full items-center gap-1 rounded-lg px-2 py-1 text-left text-[12.5px] transition", active.thread === t.thread ? "bg-[var(--surface-2)] text-[var(--fg)]" : "text-[var(--fg-2)] hover:bg-[var(--surface)]")}>
                      <ChevronRight size={12} className="shrink-0 text-[var(--fg-3)]" />
                      <span className="truncate">{t.thread}</span>
                      {pending.some((a) => a.key.persona === p.id && a.key.thread === t.thread) && <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-[#e5872b]" />}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </nav>
      <div className="flex items-center gap-2 border-t border-[var(--line)] px-3 py-3">
        <button onClick={() => onSettings("channels")} className="flex flex-1 items-center gap-2 rounded-full border border-[var(--line)] bg-[var(--bg)] px-3.5 py-2 text-[13px] transition hover:bg-[var(--surface)]">
          <Plug size={15} className="text-[var(--fg-2)]" />
          连接渠道
        </button>
        <IconButton label="设置" onClick={() => onSettings("personas")}>
          <Cog size={17} />
        </IconButton>
      </div>
    </aside>
  );
}

export function App() {
  const token = localStorage.getItem(TOKEN);
  const [st, setSt] = useState<ConnState>({});
  const gw = useMemo<Gateway | undefined>(() => (token ? connect(token, (x) => setSt((s) => ({ ...s, ...x }))) : undefined), [token]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [pending, setPending] = useState<Approval[]>([]);
  const [active, setActive] = useState<Key>({ persona: "main", thread: DM });
  const [previews, setPreviews] = useState<Record<string, { text: string; ts?: string }>>({});
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [threads, setThreads] = useState<ThreadInfo[]>([]);
  const [settings, setSettings] = useState<{ tab: Tab; persona?: string }>();
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const ready = st.ready;
  const [epoch, setEpoch] = useState(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  // 连上（含重连）：分身、在等的审批、各分身最近一句、有哪些对话
  useEffect(() => {
    if (!ready || !gw) return;
    setPersonas(ready.personas);
    setPending(ready.pending);
    setBusy({}); // 断线期间的 turn/end 收不到：各对话重新拉历史时再算
    setEpoch((n) => n + 1);
    const pv: Record<string, { text: string; ts?: string }> = {};
    for (const t of ready.recent) if (t.key.thread === DM && t.text) pv[t.key.persona] = { text: t.text };
    void gw.call<ThreadInfo[]>({ type: "threads" }).then(
      (ts) => {
        setThreads(ts);
        for (const t of ts) if (t.thread === DM) pv[t.persona] = { text: pv[t.persona]?.text ?? "", ts: t.updated };
        setPreviews({ ...pv });
      },
      () => setPreviews(pv),
    );
    // 推送通知点进来：/approve/<编号> 打开那条审批所在的对话
    const n = Number(location.pathname.split("/approve/")[1]);
    const a = n ? ready.pending.find((x) => x.n === n) : undefined;
    if (a) setActive({ persona: a.key.persona, thread: a.key.thread });
    if (location.pathname !== "/") history.replaceState(null, "", "/");
  }, [ready]);
  useEffect(() => void (st.personas && setPersonas(st.personas)), [st.personas]);

  useEffect(
    () =>
      gw?.on((ev) => {
        if (ev.type === "approval") setPending((p) => [...p.filter((a) => a.n !== ev.approval.n), ev.approval]);
        if (ev.type === "event") {
          const e = ev.event;
          if (e.type === "approval/answered") setPending((p) => p.filter((a) => !(a.seq === e.requestSeq && a.key.persona === ev.key.persona && a.key.thread === ev.key.thread)));
          if (ev.key.thread === DM && (e.type === "turn/start" || e.type === "turn/end")) setBusy((b) => ({ ...b, [ev.key.persona]: e.type === "turn/start" }));
          if (ev.key.thread !== DM && e.type === "inbox/received")
            setThreads((ts) => [{ persona: ev.key.persona, thread: ev.key.thread, updated: e.ts }, ...ts.filter((t) => !(t.persona === ev.key.persona && t.thread === ev.key.thread))]);
        }
        if (ev.type === "turn-done" && ev.turn.key.thread === DM && ev.turn.text) {
          const p = ev.turn.key.persona;
          setPreviews((x) => ({ ...x, [p]: { text: ev.turn.text, ts: new Date().toISOString() } }));
          const cur = activeRef.current;
          if (cur.persona !== p || cur.thread !== DM || document.hidden) setUnread((u) => ({ ...u, [p]: (u[p] ?? 0) + 1 }));
        }
      }),
    [gw],
  );

  useEffect(() => {
    const f = () => {
      const cur = activeRef.current;
      if (!document.hidden && cur.thread === DM) setUnread((u) => (u[cur.persona] ? { ...u, [cur.persona]: 0 } : u));
    };
    document.addEventListener("visibilitychange", f);
    return () => document.removeEventListener("visibilitychange", f);
  }, []);

  if (!token || st.unauthorized) return <Login error={st.error} />;
  if (!ready || !gw) return <div className="flex h-full items-center justify-center text-[13px] text-[var(--fg-3)]">{st.offline ? "连不上网关，在重试…" : "连接中…"}</div>;
  if (ready.role !== "owner") return <Login error="这个令牌不是主人的" />;

  const pick = (k: Key) => {
    setActive(k);
    setDrawer(false);
    if (k.thread === DM) setUnread((u) => ({ ...u, [k.persona]: 0 }));
  };
  const persona = personas.find((p) => p.id === active.persona) ?? { id: active.persona, instructions: "" };
  const name = namesOf(personas)[persona.id] ?? nameOf(persona);
  const sidebar = (onCollapse?: () => void) => (
    <Sidebar personas={personas} active={active} previews={previews} unread={unread} busy={busy} pending={pending} threads={threads} offline={st.offline} onPick={pick} onSettings={(tab) => (setSettings({ tab }), setDrawer(false))} onCollapse={onCollapse} />
  );
  const intro = persona.instructions ? short(persona.instructions.split("\n").filter(Boolean).slice(0, 2).join(" "), 120) : "你的私人助理：记事、查东西、跑腿。跟它说「你以后…」，它会记住。";
  return (
    <div className="flex h-full">
      {!collapsed && <div className="hidden md:block">{sidebar(() => setCollapsed(true))}</div>}
      {collapsed && (
        <div className="fixed left-3 top-3 z-10 hidden md:block">
          <IconButton label="展开" onClick={() => setCollapsed(false)}>
            <PanelLeftOpen size={17} />
          </IconButton>
        </div>
      )}
      {drawer && (
        <div className="fixed inset-0 z-20 flex md:hidden">
          {sidebar()}
          <button aria-label="关闭" className="flex-1 bg-black/30" onClick={() => setDrawer(false)} />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {ready.protocol !== PROTOCOL && (
          <button onClick={() => location.reload()} className="bg-[var(--warn-bg)] py-1.5 text-[12.5px]">
            网关升级了，点这里刷新
          </button>
        )}
        <Chat
          key={`${active.persona}/${active.thread}`}
          gw={gw}
          epoch={epoch}
          tkey={{ ...active, trust: ready.owner }}
          title={active.thread === DM ? name : `${name} · ${active.thread}`}
          intro={intro}
          pending={pending}
          readOnly={active.thread !== DM}
          onMenu={() => setDrawer(true)}
          onBusy={(b) => active.thread === DM && setBusy((x) => (x[active.persona] === b ? x : { ...x, [active.persona]: b }))}
        />
      </div>
      {settings && (
        <Settings
          gw={gw}
          ready={ready}
          personas={personas}
          tab={settings.tab}
          persona={settings.persona}
          onClose={() => setSettings(undefined)}
          onOpenChat={(id) => (setSettings(undefined), pick({ persona: id, thread: DM }))}
        />
      )}
    </div>
  );
}

/** 配对链接打开：/pair#<码> 换成这台设备的令牌（码别留在地址栏和历史里）。 */
export async function boot() {
  if (location.pathname === "/pair" && location.hash.length > 1) {
    const code = location.hash.slice(1);
    history.replaceState(null, "", "/");
    const bad = await pair(code);
    if (bad) alert(bad);
  }
}
