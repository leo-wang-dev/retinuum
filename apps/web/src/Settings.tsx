// 设置弹窗：分身（工具、预算、新建）、渠道（哪些在跑、怎么启动）、密钥、花费、设备（扫码添加、通知）。
import qrcode from "qrcode-generator";
import { ChevronLeft, KeyRound, Plug, Plus, Smartphone, Users, Wallet, X } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { nameOf, TOKEN, type Gateway, type Ready } from "./gateway.ts";
import { Orb } from "./Orb.tsx";
import { btnMain, btnSoft, cx, Dot, IconButton, input, pill, Row, short } from "./ui.tsx";

export type Tab = "personas" | "new-persona" | "channels" | "vault" | "spend" | "devices";
type Persona = Ready["personas"][number];

const SECTIONS: { id: Tab; label: string; icon: typeof Users }[] = [
  { id: "personas", label: "分身", icon: Users },
  { id: "channels", label: "渠道", icon: Plug },
  { id: "vault", label: "密钥", icon: KeyRound },
  { id: "spend", label: "花费", icon: Wallet },
  { id: "devices", label: "设备", icon: Smartphone },
];

const errText = (e: unknown) => (e as Error).message;

function Msg({ text }: { text: string }) {
  return text ? <div className="py-2 text-[12.5px] text-[var(--fg-2)]">{text}</div> : null;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-[13px] font-medium">{label}</span>
      {children}
      {hint && <span className="block text-[12px] text-[var(--fg-3)]">{hint}</span>}
    </label>
  );
}

function PersonaDetail({ gw, p, onBack }: { gw: Gateway; p: Persona; onBack: () => void }) {
  const [c, setC] = useState<{ tools?: string[]; dailyUsd?: number; todayUsd: number }>();
  const [tools, setTools] = useState("");
  const [usd, setUsd] = useState("");
  const [msg, setMsg] = useState("");
  const show = (x: NonNullable<typeof c>) => (setC(x), setTools((x.tools ?? []).join(", ")), setUsd(x.dailyUsd === undefined ? "" : String(x.dailyUsd)));
  useEffect(() => void gw.call({ type: "persona-config", persona: p.id }).then(show, (e) => setMsg(errText(e))), [p.id]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const list = tools.split(/[,，\s]+/).filter(Boolean);
    try {
      show(await gw.call({ type: "persona-config", persona: p.id, set: { tools: list.length ? list : null, dailyUsd: usd === "" ? null : Number(usd) } }));
      setMsg("存好了。放宽的工具要重启网关才会出现在它的工具清单里。");
    } catch (x) {
      setMsg(errText(x));
    }
  };
  return (
    <div className="py-4">
      <button onClick={onBack} className="mb-4 flex items-center gap-1 text-[13px] text-[var(--fg-2)] hover:text-[var(--fg)]">
        <ChevronLeft size={15} />
        所有分身
      </button>
      <div className="mb-5 flex items-center gap-3">
        <Orb id={p.id} size={44} />
        <div>
          <div className="text-[16px] font-semibold">{nameOf(p)}</div>
          <div className="text-[12.5px] text-[var(--fg-2)]">{c ? `今天花了 $${c.todayUsd.toFixed(3)}` : p.id}</div>
        </div>
      </div>
      {c && (
        <form onSubmit={save} className="space-y-4">
          <Field label="能用的工具" hint="空 = 不限。可写工具名或组名，如 group:fs, web_fetch, routine">
            <input className={input} value={tools} onChange={(e) => setTools(e.target.value)} placeholder="不限" />
          </Field>
          <Field label="每天最多花多少（美元）" hint="空 = 只受全家的上限">
            <input className={input} value={usd} onChange={(e) => setUsd(e.target.value)} inputMode="decimal" placeholder="不单独限" />
          </Field>
          <button className={btnMain}>保存</button>
        </form>
      )}
      <Msg text={msg} />
      <div className="mt-6 text-[13px] font-medium">它的做法（AGENT.md）</div>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3 text-[12.5px] leading-relaxed text-[var(--fg-2)]">{p.instructions || "（还没写：用的是默认做法。跟它说「你以后…」它会自己记下。）"}</pre>
    </div>
  );
}

function NewPersona({ gw, onDone }: { gw: Gateway; onDone: (id: string) => void }) {
  const [templates, setTemplates] = useState<{ id: string; title: string; text: string }[]>([]);
  const [id, setId] = useState("");
  const [ins, setIns] = useState("");
  const [msg, setMsg] = useState("");
  useEffect(() => void gw.call({ type: "persona-templates" }).then(setTemplates, () => {}), []);
  const create = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await gw.call({ type: "new-persona", persona: id.trim(), instructions: ins });
      onDone(id.trim());
    } catch (x) {
      setMsg(errText(x));
    }
  };
  return (
    <form onSubmit={create} className="space-y-4 py-4">
      {templates.length > 0 && (
        <div>
          <div className="mb-2 text-[13px] font-medium">从模板开始</div>
          <div className="flex flex-wrap gap-2">
            {templates.map((t) => (
              <button type="button" key={t.id} onClick={() => (setIns(t.text), setId((x) => x || t.id))} className={cx(pill, ins === t.text && "border-[var(--fg)]")}>
                {t.title}
              </button>
            ))}
          </div>
        </div>
      )}
      <Field label="名字" hint="字母开头，小写字母、数字、横线，如 work">
        <input className={input} value={id} onChange={(e) => setId(e.target.value)} placeholder="work" />
      </Field>
      <Field label="它是谁、管什么" hint="第一行写个短名字更好认，如「工作助理：管我工作上的事」">
        <textarea className={`${input} h-44 resize-none`} value={ins} onChange={(e) => setIns(e.target.value)} />
      </Field>
      <button className={btnMain} disabled={!id.trim()}>
        建好
      </button>
      <Msg text={msg} />
    </form>
  );
}

function Personas({ gw, personas, open: start, onOpenChat }: { gw: Gateway; personas: Persona[]; open?: string; onOpenChat: (id: string) => void }) {
  const [open, setOpen] = useState(start);
  const p = personas.find((x) => x.id === open);
  if (p) return <PersonaDetail gw={gw} p={p} onBack={() => setOpen(undefined)} />;
  return (
    <div className="py-1">
      {personas.map((x) => (
        <div key={x.id} className="flex items-center gap-3 border-b border-[var(--line)] py-3 last:border-0">
          <Orb id={x.id} size={34} />
          <div className="min-w-0 flex-1 cursor-pointer" onClick={() => setOpen(x.id)}>
            <div className="text-[14px]">{nameOf(x)}</div>
            <div className="truncate text-[12.5px] text-[var(--fg-2)]">{short((x.instructions || "默认做法").split("\n").slice(0, 2).join(" "), 60)}</div>
          </div>
          <button className={pill} onClick={() => onOpenChat(x.id)}>
            聊天
          </button>
          <button className={pill} onClick={() => setOpen(x.id)}>
            设置
          </button>
        </div>
      ))}
    </div>
  );
}

type Conn = { name: string; role: string; since: string; channel?: { channel: string; push: boolean; owner: boolean; error?: string; errorAt?: string } };

function Channels({ gw }: { gw: Gateway }) {
  const [catalog, setCatalog] = useState<{ name: string; title: string; command: string; required: string[]; optional: string[]; note?: string }[]>([]);
  const [conns, setConns] = useState<Conn[]>([]);
  const [open, setOpen] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    const load = () => Promise.all([gw.call({ type: "connectors" }), gw.call<Conn[]>({ type: "clients" })]).then(([a, b]) => (setCatalog(a), setConns(b)), (e) => setErr(errText(e)));
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="py-1">
      <Msg text={err} />
      {catalog.map((c) => {
        const on = conns.filter((x) => x.channel?.channel === c.name);
        const bad = on.find((x) => x.channel?.error);
        return (
          <div key={c.name} className="border-b border-[var(--line)] py-3.5 last:border-0">
            <div className="flex items-center gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-[14px]">{c.title}</div>
                <div className="text-[12.5px] text-[var(--fg-2)]">
                  {on.length
                    ? [on[0]!.channel!.owner ? "主人已设" : "还没设主人", on[0]!.channel!.push ? "提醒和审批会推到这里" : "", bad ? `最近出错：${short(bad.channel!.error, 80)}` : ""].filter(Boolean).join(" · ")
                    : "没在跑"}
                </div>
              </div>
              {on.length ? <Dot on={!bad} text={bad ? "有问题" : "在跑"} /> : null}
              <button className={pill} onClick={() => setOpen(open === c.name ? "" : c.name)}>
                {open === c.name ? "收起" : on.length ? "启动方式" : "连接"}
              </button>
            </div>
            {open === c.name && (
              <div className="mt-3 space-y-2 rounded-xl bg-[var(--surface)] p-3 text-[12.5px] text-[var(--fg-2)]">
                <div>
                  在装着 Retinuum 的机器上设好环境变量，然后运行 <code className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 font-mono text-[var(--fg)]">{c.command}</code>
                </div>
                {c.required.length > 0 && (
                  <div>
                    要设：
                    {c.required.map((v) => (
                      <code key={v} className="mr-1.5 rounded bg-[var(--surface-2)] px-1.5 py-0.5 font-mono text-[var(--fg)]">
                        {v}
                      </code>
                    ))}
                  </div>
                )}
                {c.optional.length > 0 && <div>可选：{c.optional.join("、")}</div>}
                {c.note && <div>{c.note}</div>}
                <div className="text-[var(--fg-3)]">凭证只放在连接器的环境变量里，这里不收、不显示。</div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Vault({ gw, personas }: { gw: Gateway; personas: Persona[] }) {
  const empty = { name: "", value: "", persona: "", url: "", method: "POST", headers: "" };
  const [list, setList] = useState<{ backend: string; items: { name: string; created: string; persona?: string; revocable: boolean; broken?: boolean }[] }>();
  const [f, setF] = useState(empty);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState("");
  const load = () => gw.call({ type: "vault-list" }).then(setList, (e) => setMsg(errText(e)));
  useEffect(() => void load(), []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const revoke = f.url ? { url: f.url, method: f.method, ...(f.headers.trim() ? { headers: JSON.parse(f.headers) } : {}) } : undefined;
      await gw.call({ type: "vault-set", name: f.name.trim(), value: f.value, ...(f.persona ? { persona: f.persona } : {}), ...(revoke ? { revoke } : {}) });
      setF(empty);
      setAdding(false);
      setMsg("存好了");
      void load();
    } catch (x) {
      setMsg(errText(x));
    }
  };
  const del = async (name: string) => {
    if (!confirm(`删掉 ${name}？有吊销地址的会先发吊销请求。`)) return;
    try {
      const r = await gw.call({ type: "vault-delete", name });
      setMsg(r?.revoke ?? (r?.deleted ? "删了" : "没有这个"));
      void load();
    } catch (x) {
      setMsg(errText(x));
    }
  };
  return (
    <div className="py-2">
      <div className="pb-2 text-[12.5px] text-[var(--fg-2)]">
        分身用的时候写 {"{{vault:名字}}"}，自己看不到值。{list && `存在${list.backend === "keychain" ? "系统钥匙串" : "加密文件"}里。`}
      </div>
      {list?.items.map((v) => (
        <Row
          key={v.name}
          title={v.name}
          sub={[new Date(v.created).toLocaleDateString("zh-CN"), v.persona ? `只给 ${nameOf(personas.find((p) => p.id === v.persona) ?? { id: v.persona })}` : "所有分身能用", v.revocable && "删时会吊销", v.broken && "读不出来（钥匙换了？），删掉重录"].filter(Boolean).join(" · ")}
          right={
            <button className="text-[13px] text-[#d64040]" onClick={() => void del(v.name)}>
              删除
            </button>
          }
        />
      ))}
      {list && list.items.length === 0 && <div className="py-3 text-[13px] text-[var(--fg-3)]">还没有密钥</div>}
      {adding ? (
        <form onSubmit={save} autoComplete="off" className="mt-4 space-y-3 rounded-2xl border border-[var(--line)] p-4">
          <Field label="名字" hint="字母开头，如 github">
            <input className={input} value={f.name} onChange={set("name")} />
          </Field>
          <Field label="值" hint="存进去以后不再显示">
            <input className={input} type="password" autoComplete="new-password" value={f.value} onChange={set("value")} />
          </Field>
          <Field label="谁能用">
            <select className={input} value={f.persona} onChange={set("persona")}>
              <option value="">所有分身</option>
              {personas.map((p) => (
                <option key={p.id} value={p.id}>
                  只给 {nameOf(p)}
                </option>
              ))}
            </select>
          </Field>
          <details className="text-[13px]">
            <summary className="cursor-pointer text-[var(--fg-2)]">删的时候调服务商的吊销接口（可不填）</summary>
            <div className="mt-2 space-y-2">
              <div className="flex gap-2">
                <select className={`${input} w-28`} value={f.method} onChange={set("method")}>
                  {["POST", "DELETE", "GET"].map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
                <input className={input} value={f.url} onChange={set("url")} placeholder="https://…（可写 {{vault:名字}}）" />
              </div>
              <input className={input} value={f.headers} onChange={set("headers")} placeholder='请求头 JSON，如 {"Authorization":"Bearer {{vault:github}}"}' />
            </div>
          </details>
          <div className="flex gap-2">
            <button className={btnMain} disabled={!f.name.trim() || !f.value}>
              存
            </button>
            <button type="button" className={btnSoft} onClick={() => setAdding(false)}>
              算了
            </button>
          </div>
        </form>
      ) : (
        <button onClick={() => setAdding(true)} className="mt-4 flex items-center gap-1.5 rounded-full bg-[var(--fg)] px-4 py-2 text-[13px] font-medium text-[var(--bg)]">
          <Plus size={15} />
          录入密钥
        </button>
      )}
      <Msg text={msg} />
    </div>
  );
}

function Spend({ gw, personas, ready }: { gw: Gateway; personas: Persona[]; ready: Ready }) {
  const [s, setS] = useState<{ todayUsd: number; dailyUsd: number }>();
  const [per, setPer] = useState<Record<string, { todayUsd: number; dailyUsd?: number }>>({});
  useEffect(() => {
    void gw.call({ type: "status" }).then(setS, () => {});
    for (const p of personas) void gw.call({ type: "persona-config", persona: p.id }).then((c) => setPer((x) => ({ ...x, [p.id]: c })), () => {});
  }, []);
  return (
    <div className="py-4">
      {s && (
        <>
          <div className="mb-1 text-[13px] text-[var(--fg-2)]">今天全家</div>
          <div className="mb-2 text-[28px] font-semibold tracking-tight">${s.todayUsd.toFixed(2)}</div>
          <div className="mb-1 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
            <div className="h-full rounded-full bg-[var(--fg)]" style={{ width: `${s.dailyUsd > 0 ? Math.min(100, (s.todayUsd / s.dailyUsd) * 100) : 100}%` }} />
          </div>
          <div className="mb-6 text-[12.5px] text-[var(--fg-2)]">每天上限 ${s.dailyUsd}，到了当天就停</div>
        </>
      )}
      <div className="mb-1 text-[13px] text-[var(--fg-2)]">各分身今天</div>
      {personas.map((p) => (
        <Row key={p.id} title={nameOf(p)} sub={per[p.id]?.dailyUsd !== undefined ? `每天最多 $${per[p.id]!.dailyUsd}` : "不单独限"} right={<span className="text-[14px] tabular-nums">${(per[p.id]?.todayUsd ?? 0).toFixed(3)}</span>} />
      ))}
      <div className="mt-6 text-[12.5px] text-[var(--fg-3)]">
        长期记忆{ready.memory ? "开着" : "关着"} · 沙箱{ready.sandbox ? "开着" : "关着"}
      </div>
    </div>
  );
}

function Qr({ text }: { text: string }) {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  return <img alt="配对二维码" className="h-44 w-44 rounded-xl border border-[var(--line)] bg-white p-2" src={q.createDataURL(5, 0)} />;
}

function Devices({ gw, self }: { gw: Gateway; self: string }) {
  const [conns, setConns] = useState<Conn[]>([]);
  const [name, setName] = useState("");
  const [link, setLink] = useState("");
  const [msg, setMsg] = useState("");
  const [push, setPush] = useState("");
  const [all, setAll] = useState<{ name: string; role: string; created: string; threadPrefix?: string }[]>([]);
  const load = () => Promise.all([gw.call<Conn[]>({ type: "clients" }), gw.call({ type: "devices" })]).then(([c, d]) => (setConns(c), setAll(d)), (e) => setMsg(errText(e)));
  useEffect(() => void load(), []);
  const revoke = async (n: string, device: boolean) => {
    const me = n === self;
    const after = device ? "要重新配对才能再连" : "要重新发令牌（pnpm gateway clients add）才能再接";
    if (!confirm(me ? `吊销「${n}」就是这台设备：会马上退出登录，${after}。继续？` : `吊销「${n}」？它会马上断开，令牌作废，${after}。`)) return;
    try {
      const r = await gw.call<{ revoked: boolean }>({ type: "revoke", name: n });
      if (me) return localStorage.removeItem(TOKEN), location.replace("/");
      setMsg(r.revoked ? `已吊销 ${n}` : `没有 ${n}（可能已经吊销过了）`);
      void load();
    } catch (x) {
      // 吊的是自己：网关先断开这条连接，收不到回复——这正说明吊上了
      if (me && errText(x) === "断开了") return localStorage.removeItem(TOKEN), location.replace("/");
      setMsg(errText(x));
    }
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() === self) return setMsg("这是现在这台设备的名字：用它配对会把这台顶下线。换个名字。");
    if (conns.some((c) => c.role === "owner" && c.name === name.trim()) && !confirm(`${name.trim()} 现在连着：新设备配对后它会被顶下线。继续？`)) return;
    try {
      const r = await gw.call({ type: "pair-device", name: name.trim() });
      setLink(`${location.origin}/pair#${r.code}`);
      setMsg("");
    } catch (x) {
      setMsg(errText(x));
    }
  };
  const subscribe = async () => {
    try {
      const auth = { authorization: `Bearer ${localStorage.getItem(TOKEN)}` };
      const res = await fetch("/push/key", { headers: auth });
      if (!res.ok) return setPush("网关没开 Web Push");
      const { key } = await res.json();
      const reg = await navigator.serviceWorker.register("/sw.js");
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const r = await fetch("/push/subscribe", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(sub) });
      setPush(r.ok ? "这台设备会收到通知了" : "订阅没成功");
    } catch (x) {
      setPush(`开不了：${errText(x)}（iPhone 要先「添加到主屏幕」，并且要 HTTPS）`);
    }
  };
  const online = (n: string) => conns.some((c) => c.name === n);
  const owners = all.filter((d) => d.role === "owner");
  // <设备>-node 是设备的「能力」令牌（位置、剪贴板等），跟着设备走，不单列
  const others = all.filter((d) => d.role !== "owner" && !(d.role === "node" && owners.some((o) => d.name === `${o.name}-node`)));
  const row = (d: (typeof all)[number], sub: string) => (
    <Row
      key={d.name}
      title={
        <span className="flex items-center gap-2">
          {d.name}
          {d.name === self && <span className="rounded-full bg-[var(--surface-2)] px-2 text-[11px] text-[var(--fg-2)]">这台</span>}
        </span>
      }
      sub={`${sub} · ${new Date(d.created).toLocaleDateString("zh-CN")} 加的`}
      right={
        <div className="flex items-center gap-3">
          <Dot on={online(d.name)} text={online(d.name) ? "在线" : "不在线"} />
          <button className="text-[13px] text-[#d64040]" onClick={() => void revoke(d.name, d.role !== "adapter")}>
            吊销
          </button>
        </div>
      }
    />
  );
  const ROLE: Record<string, string> = { adapter: "接入", node: "设备能力" };
  return (
    <div className="py-2">
      <div className="pb-1 text-[13px] text-[var(--fg-2)]">你的设备</div>
      {!owners.some((d) => d.name === self) && <Row title={<span className="flex items-center gap-2">{self === "owner" ? "主令牌" : self}<span className="rounded-full bg-[var(--surface-2)] px-2 text-[11px] text-[var(--fg-2)]">这台</span></span>} sub={self === "owner" ? "用的是网关的主令牌（data/gateway.token），不能在这里吊销" : undefined} right={<Dot on text="在线" />} />}
      {owners.map((d) => row(d, "设备"))}
      {others.length > 0 && <div className="pb-1 pt-5 text-[13px] text-[var(--fg-2)]">接入的渠道和插件</div>}
      {others.map((d) => row(d, `${ROLE[d.role] ?? d.role}${d.threadPrefix ? ` · 对话前缀 ${d.threadPrefix}` : ""}`))}
      <div className="mt-6 rounded-2xl border border-[var(--line)] p-4">
        <div className="mb-3 text-[14px] font-medium">添加设备</div>
        {link ? (
          <div className="flex flex-col items-center gap-3 text-center">
            <Qr text={link} />
            <div className="text-[12.5px] text-[var(--fg-2)]">用新设备扫码，或把链接发过去打开。10 分钟内有效，只能用一次。</div>
            <code className="max-w-full select-all break-all rounded-lg bg-[var(--surface)] px-2 py-1 font-mono text-[12px]">{link}</code>
            <button className={btnSoft} onClick={() => (setLink(""), setName(""))}>
              好了
            </button>
          </div>
        ) : (
          <form onSubmit={add} className="flex gap-2">
            <input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="给它起个名字，如 iphone" />
            <button className={btnMain} disabled={!name.trim()}>
              生成二维码
            </button>
          </form>
        )}
        <Msg text={msg} />
      </div>
      {"serviceWorker" in navigator && "PushManager" in window && (
        <div className="mt-4 flex items-center gap-3">
          <button className={pill} onClick={() => void subscribe()}>
            在这台设备上收通知
          </button>
          <span className="text-[12.5px] text-[var(--fg-2)]">{push}</span>
        </div>
      )}
    </div>
  );
}

export function Settings({ gw, ready, personas, tab: start, persona, onClose, onOpenChat }: { gw: Gateway; ready: Ready; personas: Persona[]; tab: Tab; persona?: string; onClose: () => void; onOpenChat: (id: string) => void }) {
  const [tab, setTab] = useState<Tab>(start);
  const title = tab === "new-persona" ? "新建分身" : SECTIONS.find((s) => s.id === tab)?.label;
  return (
    <div className="fixed inset-0 z-30 flex items-end justify-center bg-black/30 backdrop-blur-[2px] sm:items-center sm:p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className="flex h-[92vh] w-full max-w-[820px] overflow-hidden rounded-t-3xl border border-[var(--line)] bg-[var(--bg)] shadow-2xl sm:h-[min(640px,92vh)] sm:rounded-3xl">
        <div className="hidden w-[200px] shrink-0 flex-col gap-0.5 border-r border-[var(--line)] bg-[var(--sidebar)] p-3 sm:flex">
          <div className="px-2 pb-3 pt-1 text-[15px] font-semibold">设置</div>
          {SECTIONS.map((s) => (
            <button key={s.id} onClick={() => setTab(s.id)} className={cx("flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13.5px] transition", tab === s.id || (tab === "new-persona" && s.id === "personas") ? "bg-[var(--surface-2)] font-medium" : "text-[var(--fg-2)] hover:bg-[var(--surface)]")}>
              <s.icon size={16} />
              {s.label}
            </button>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-[var(--line)] px-5 sm:px-6">
            <span className="text-[15px] font-semibold">{title}</span>
            <div className="flex items-center gap-1">
              {tab === "personas" && (
                <button className={pill} onClick={() => setTab("new-persona")}>
                  新建
                </button>
              )}
              <IconButton label="关闭" onClick={onClose}>
                <X size={18} />
              </IconButton>
            </div>
          </div>
          <div className="flex gap-1 overflow-x-auto border-b border-[var(--line)] px-4 py-2 sm:hidden">
            {SECTIONS.map((s) => (
              <button key={s.id} onClick={() => setTab(s.id)} className={cx("shrink-0 rounded-full px-3 py-1 text-[13px]", tab === s.id ? "bg-[var(--surface-2)] font-medium" : "text-[var(--fg-2)]")}>
                {s.label}
              </button>
            ))}
          </div>
          <div className="flex-1 overflow-y-auto px-5 sm:px-6">
            {tab === "personas" && <Personas gw={gw} personas={personas} open={persona} onOpenChat={onOpenChat} />}
            {tab === "new-persona" && <NewPersona gw={gw} onDone={onOpenChat} />}
            {tab === "channels" && <Channels gw={gw} />}
            {tab === "vault" && <Vault gw={gw} personas={personas} />}
            {tab === "spend" && <Spend gw={gw} personas={personas} ready={ready} />}
            {tab === "devices" && <Devices gw={gw} self={ready.client} />}
          </div>
        </div>
      </div>
    </div>
  );
}
