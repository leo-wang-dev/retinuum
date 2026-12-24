// 控制台：手机、电脑浏览器里用的主人界面（聊天、审批、线、分身、花费）。不用构建：Preact + htm 直接跑。
// 令牌放 localStorage（CSP 只许同源脚本，没有第三方代码）；配对链接 /pair#<码> 换成这台设备自己的令牌。
import { html, render, useEffect, useMemo, useRef, useState } from "/vendor/preact-htm.js";

const PROTOCOL = 2;
// 「开启每日总结」就是替主人说这句话：分身自己用定时任务设好（没有写死的总结流程）
const DAILY_SUMMARY = "请每天晚上 9 点（按我的时区）给我发一份当天的总结：今天聊了什么、办了什么、还有什么没办完。用你的定时任务设好，设好后告诉我。";
const TOKEN = "retinuum.token";

/** 连网关：hello → ready；断了 2 秒后重连。call() 发请求等回复；on() 收 home 事件。 */
function gateway(token, onState) {
  let ws;
  let id = 0;
  let closed = false;
  const waiting = new Map();
  const listeners = new Set();
  const open = () => {
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/`);
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token }));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.type === "ready") onState({ ready: msg });
      else if (msg.type === "home") for (const f of listeners) f(msg.event);
      else if (msg.type === "reply") {
        const w = waiting.get(msg.id);
        waiting.delete(msg.id);
        if (msg.personas) onState({ personas: msg.personas });
        msg.ok ? w?.ok(msg.value) : w?.fail(new Error(msg.error));
      }
    };
    ws.onclose = (e) => {
      for (const w of waiting.values()) w.fail(new Error("断开了"));
      waiting.clear();
      if (e.code === 4003) return onState({ error: "令牌不对或已被吊销", unauthorized: true });
      onState({ offline: true });
      if (!closed) setTimeout(open, 2000);
    };
  };
  open();
  return {
    call: (msg) =>
      new Promise((ok, fail) => {
        const n = ++id;
        waiting.set(n, { ok, fail });
        if (ws.readyState !== 1) return waiting.delete(n), fail(new Error("还没连上"));
        ws.send(JSON.stringify({ id: n, ...msg }));
      }),
    on: (f) => (listeners.add(f), () => listeners.delete(f)),
    close: () => ((closed = true), ws.close()),
  };
}

const textOf = (content) => (Array.isArray(content) ? content.filter((c) => c.type === "text").map((c) => c.text).join("") : "");
const short = (v, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  return s.length > n ? s.slice(0, n) + "…" : s;
};

/** 日志事件 → 聊天里的一行（不认识的不显示）。 */
function line(e) {
  if (e.type === "inbox/received") return { k: e.seq, cls: e.source === "owner" ? "me" : "tool", text: e.source === "owner" ? e.text : `（${e.source}）${short(e.text, 300)}` };
  if (e.type === "llm/response") {
    const t = textOf(e.message.content);
    return t ? { k: e.seq, cls: "", text: t } : undefined;
  }
  if (e.type === "tool/call") return { k: e.seq, cls: "tool", text: `▸ ${e.name} ${short(e.args, 160)}` };
  if (e.type === "turn/end" && e.stop !== "done") return { k: e.seq, cls: "tool", text: `（这一轮停了：${e.stop}${e.error ? ` ${short(e.error, 200)}` : ""}）` };
  return undefined;
}

function Thread({ gw, tkey, readOnly }) {
  const [events, setEvents] = useState([]);
  const [draft, setDraft] = useState("");
  const [stream, setStream] = useState("");
  const [err, setErr] = useState("");
  const bottom = useRef();
  useEffect(() => {
    setEvents([]);
    gw.call({ type: "history", persona: tkey.persona, thread: tkey.thread, limit: 300 }).then(setEvents, (e) => setErr(e.message));
    return gw.on((ev) => {
      if (!ev.key || ev.key.persona !== tkey.persona || ev.key.thread !== tkey.thread) return;
      if (ev.type === "event") {
        setEvents((xs) => (xs.some((x) => x.seq === ev.event.seq) ? xs : [...xs, ev.event]));
        if (ev.event.type === "llm/response") setStream("");
      } else if (ev.type === "delta" && ev.delta.type === "text") setStream((s) => s + ev.delta.text);
    });
  }, [tkey.persona, tkey.thread]);
  useEffect(() => bottom.current?.scrollIntoView({ block: "end" }), [events.length, stream]);
  const send = async (e) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    try {
      await gw.call({ type: "send", key: tkey, text });
    } catch (x) {
      setErr(x.message);
      setDraft(text);
    }
  };
  const lines = events.map(line).filter(Boolean);
  return html`<div>
    ${err && html`<p class="mute">${err}</p>`}
    ${lines.map((l) => html`<div key=${l.k} class=${`msg ${l.cls}`}>${l.text}</div>`)}
    ${stream && html`<div class="msg">${stream}</div>`}
    <div ref=${bottom}></div>
    ${!readOnly &&
    html`<form class="send" onSubmit=${send}>
      <textarea value=${draft} onInput=${(e) => setDraft(e.target.value)} placeholder="说点什么" onKeyDown=${(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && send(e)}></textarea>
      <button class="primary">发送</button>
      <button type="button" onClick=${() => gw.call({ type: "abort", key: tkey })}>停</button>
    </form>`}
  </div>`;
}

function Approvals({ gw, pending, focus }) {
  const [busy, setBusy] = useState(0);
  const answer = async (a, choice) => {
    setBusy(a.n);
    try {
      await gw.call({ type: "answer", key: a.key, seq: a.seq, choice });
    } finally {
      setBusy(0);
    }
  };
  if (!pending.length) return html`<p class="mute">没有等你批的。</p>`;
  return pending.map(
    (a) => html`<div class="card" key=${a.n} style=${focus === a.n ? "outline: 2px solid var(--accent)" : ""}>
      <div class="row"><b>#${a.n} ${a.name}</b><span class="mute">${a.key.persona} / ${a.key.thread}</span></div>
      <p>${a.reason}</p>
      <pre>${short(a.args, 2000)}</pre>
      <div class="row">
        <button class="primary" disabled=${busy === a.n} onClick=${() => answer(a, "once")}>这次可以</button>
        <button disabled=${busy === a.n} onClick=${() => answer(a, "always")}>以后都可以</button>
        <button disabled=${busy === a.n} onClick=${() => answer(a, "deny")}>不行</button>
      </div>
    </div>`,
  );
}

function Threads({ gw, open }) {
  const [list, setList] = useState([]);
  useEffect(() => void gw.call({ type: "threads" }).then(setList), []);
  return html`<table>
    <tr><th>分身</th><th>线</th><th>最近</th></tr>
    ${list.map((t) => html`<tr key=${t.persona + t.thread} onClick=${() => open(t)} style="cursor:pointer"><td>${t.persona}</td><td>${t.thread}</td><td class="mute">${new Date(t.updated).toLocaleString()}</td></tr>`)}
  </table>`;
}

/** 一个分身的设置：工具白名单（空 = 不限）、每天预算（空 = 只受一家子的上限）。只有主人能改。 */
function PersonaConfig({ gw, id }) {
  const [c, setC] = useState();
  const [tools, setTools] = useState("");
  const [usd, setUsd] = useState("");
  const [msg, setMsg] = useState("");
  const show = (x) => (setC(x), setTools((x.tools ?? []).join(", ")), setUsd(x.dailyUsd ?? ""));
  useEffect(() => void gw.call({ type: "persona-config", persona: id }).then(show, (e) => setMsg(e.message)), [id]);
  const save = async (e) => {
    e.preventDefault();
    const list = tools.split(/[,，\s]+/).filter(Boolean);
    try {
      show(await gw.call({ type: "persona-config", persona: id, set: { tools: list.length ? list : null, dailyUsd: usd === "" ? null : Number(usd) } }));
      setMsg("存好了（放宽的工具要重启网关才出现在它的工具清单里）");
    } catch (x) {
      setMsg(x.message);
    }
  };
  if (!c) return html`<p class="mute">${msg}</p>`;
  return html`<form onSubmit=${save} style="display:grid;gap:6px">
    <span class="mute">今天花了 $${c.todayUsd.toFixed(3)}</span>
    <input value=${tools} onInput=${(e) => setTools(e.target.value)} placeholder="能用的工具（空 = 不限），如 group:fs, web_fetch, routine" />
    <input value=${usd} onInput=${(e) => setUsd(e.target.value)} inputmode="decimal" placeholder="每天预算 $（空 = 只受一家子的上限）" />
    <div class="row"><button>存设置</button><span class="mute">${msg}</span></div>
  </form>`;
}

function Personas({ gw, personas }) {
  const [id, setId] = useState("");
  const [ins, setIns] = useState("");
  const [msg, setMsg] = useState("");
  const [templates, setTemplates] = useState([]);
  const [open, setOpen] = useState("");
  useEffect(() => void gw.call({ type: "persona-templates" }).then(setTemplates, () => {}), []);
  const pick = (tid) => {
    const t = templates.find((x) => x.id === tid);
    if (!t) return;
    setIns(t.text);
    if (!id) setId(t.id);
  };
  const create = async (e) => {
    e.preventDefault();
    try {
      await gw.call({ type: "new-persona", persona: id.trim(), instructions: ins });
      setId(""), setIns(""), setMsg("建好了");
    } catch (x) {
      setMsg(x.message);
    }
  };
  return html`<div>
    ${personas.map(
      (p) => html`<div class="card" style="background:none" key=${p.id}>
        <div class="row"><b>${p.id}</b><button onClick=${() => setOpen(open === p.id ? "" : p.id)}>${open === p.id ? "收起" : "工具和预算"}</button></div>
        <p class="mute" style="white-space:pre-wrap">${short(p.instructions ?? "", 600)}</p>
        ${open === p.id && html`<${PersonaConfig} gw=${gw} id=${p.id} />`}
      </div>`,
    )}
    <form onSubmit=${create} style="display:grid;gap:8px;margin-top:16px">
      <b>新建分身</b>
      ${templates.length > 0 &&
      html`<select onChange=${(e) => pick(e.target.value)}>
        <option value="">从模板开始（可不选）</option>
        ${templates.map((t) => html`<option value=${t.id}>${t.title}</option>`)}
      </select>`}
      <input value=${id} onInput=${(e) => setId(e.target.value)} placeholder="名字（字母开头）" />
      <textarea style="height:160px" value=${ins} onInput=${(e) => setIns(e.target.value)} placeholder="它是谁、管什么"></textarea>
      <div class="row"><button class="primary">建</button><span class="mute">${msg}</span></div>
    </form>
  </div>`;
}

/** 渠道：哪些连接器在跑（连接器自报的状态）、怎么启动（命令和环境变量名；凭证只放环境变量，这里不填）。 */
function Channels({ gw }) {
  const [catalog, setCatalog] = useState([]);
  const [conns, setConns] = useState([]);
  const [err, setErr] = useState("");
  const load = () => Promise.all([gw.call({ type: "connectors" }), gw.call({ type: "clients" })]).then(([a, b]) => (setCatalog(a), setConns(b)), (e) => setErr(e.message));
  useEffect(() => {
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  const running = (name) => conns.filter((c) => c.channel?.channel === name);
  const others = conns.filter((c) => !c.channel);
  return html`<div>
    ${err && html`<p class="mute">${err}</p>`}
    ${catalog.map((c) => {
      const on = running(c.name);
      return html`<div class="card" style="background:none" key=${c.name}>
        <div class="row"><b>${c.title}</b><span class="mute">${on.length ? `在跑（${on.length}）` : "没在跑"}</span></div>
        ${on.map(
          (x) => html`<p class="mute">连上于 ${new Date(x.since).toLocaleString()} · 推送${x.channel.push ? "走这里" : "不走这里"} · 主人${x.channel.owner ? "已设" : "没设"}${x.channel.error ? ` · 最近出错：${x.channel.error}（${new Date(x.channel.errorAt).toLocaleString()}）` : ""}</p>`,
        )}
        <details><summary class="mute">怎么启动</summary>
          <p><code>${c.command}</code></p>
          ${c.required.length > 0 && html`<p>要设的环境变量：${c.required.map((v) => html`<code key=${v}>${v} </code>`)}</p>`}
          ${c.optional.length > 0 && html`<p class="mute">可选：${c.optional.join("、")}</p>`}
          ${c.note && html`<p class="mute">${c.note}</p>`}
        </details>
      </div>`;
    })}
    <b>其他连着的客户端</b>
    <table>
      <tr><th>名字</th><th>角色</th><th>连上于</th></tr>
      ${others.map((c, i) => html`<tr key=${i}><td>${c.name}</td><td>${c.role}</td><td class="mute">${new Date(c.since).toLocaleString()}</td></tr>`)}
    </table>
    <p class="mute">渠道的凭证只放在连接器进程的环境变量里，控制台不收、不显示。</p>
  </div>`;
}

/** 密钥仓库：录入（值只进不出）、列表（只有名字）、删（有吊销地址就顺带吊销）。 */
function Vault({ gw, personas }) {
  const [list, setList] = useState();
  const [f, setF] = useState({ name: "", value: "", persona: "", url: "", method: "POST", headers: "" });
  const [msg, setMsg] = useState("");
  const load = () => gw.call({ type: "vault-list" }).then(setList, (e) => setMsg(e.message));
  useEffect(() => void load(), []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async (e) => {
    e.preventDefault();
    try {
      const revoke = f.url ? { url: f.url, method: f.method, ...(f.headers.trim() ? { headers: JSON.parse(f.headers) } : {}) } : undefined;
      await gw.call({ type: "vault-set", name: f.name.trim(), value: f.value, ...(f.persona ? { persona: f.persona } : {}), ...(revoke ? { revoke } : {}) });
      setF({ name: "", value: "", persona: "", url: "", method: "POST", headers: "" });
      setMsg("存好了");
      load();
    } catch (x) {
      setMsg(x.message);
    }
  };
  const del = async (name) => {
    if (!confirm(`删掉 ${name}？有吊销地址的会先发吊销请求。`)) return;
    try {
      const r = await gw.call({ type: "vault-delete", name });
      setMsg(r.revoke ?? (r.deleted ? "删了" : "没有这个"));
      load();
    } catch (x) {
      setMsg(x.message);
    }
  };
  return html`<div>
    <p class="mute">分身在工具里写 {{vault:名字}} 用密钥，看不到值。${list ? `存在${list.backend === "keychain" ? "系统钥匙串" : "加密文件"}里。` : ""}</p>
    <table>
      <tr><th>名字</th><th>分身</th><th>录入</th><th></th></tr>
      ${(list?.items ?? []).map(
        (v) => html`<tr key=${v.name}><td>${v.name}</td><td>${v.persona ?? "都能用"}</td><td class="mute">${new Date(v.created).toLocaleString()}${v.revocable ? " · 能吊销" : ""}${v.broken ? " · 读不出来（钥匙换了？），删掉重录" : ""}</td><td><button onClick=${() => del(v.name)}>删</button></td></tr>`,
      )}
    </table>
    <form onSubmit=${save} style="display:grid;gap:8px;margin-top:16px" autocomplete="off">
      <b>录入密钥</b>
      <input value=${f.name} onInput=${set("name")} placeholder="名字（字母开头），如 github" />
      <input type="password" autocomplete="new-password" value=${f.value} onInput=${set("value")} placeholder="值（存进去以后不再显示）" />
      <select value=${f.persona} onChange=${set("persona")}>
        <option value="">所有分身都能用</option>
        ${personas.map((p) => html`<option value=${p.id}>只给 ${p.id}</option>`)}
      </select>
      <details><summary class="mute">删的时候调服务商的吊销接口（可不填）</summary>
        <div style="display:grid;gap:6px;margin-top:6px">
          <div class="row"><select value=${f.method} onChange=${set("method")} style="flex:0">${["POST", "DELETE", "GET"].map((m) => html`<option>${m}</option>`)}</select><input value=${f.url} onInput=${set("url")} placeholder="https://…（可写 {{vault:这个密钥的名字}}）" /></div>
          <input value=${f.headers} onInput=${set("headers")} placeholder='请求头 JSON，如 {"Authorization":"Bearer {{vault:github}}"}' />
        </div>
      </details>
      <div class="row"><button class="primary">存</button><span class="mute">${msg}</span></div>
    </form>
  </div>`;
}

function Spend({ gw, ready }) {
  const [s, setS] = useState();
  useEffect(() => void gw.call({ type: "status" }).then(setS), []);
  return html`<div>
    ${s && html`<p>今天花了 <b>$${s.todayUsd.toFixed(3)}</b>，每天上限 $${s.dailyUsd}</p>`}
    <p class="mute">记忆：${ready.memory ? "开" : "关"}；沙箱：${ready.sandbox ? "开" : "关"}</p>
    <${PushToggle} />
  </div>`;
}

function PushToggle() {
  const [state, setState] = useState("");
  const on = async () => {
    try {
      const res = await fetch("/push/key", { headers: { authorization: `Bearer ${localStorage.getItem(TOKEN)}` } });
      if (!res.ok) return setState("网关没开 Web Push");
      const { key } = await res.json();
      const reg = await navigator.serviceWorker.register("/sw.js");
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const r = await fetch("/push/subscribe", { method: "POST", headers: { authorization: `Bearer ${localStorage.getItem(TOKEN)}`, "content-type": "application/json" }, body: JSON.stringify(sub) });
      setState(r.ok ? "这台设备会收到通知" : "订阅没成功");
    } catch (e) {
      setState(`开不了：${e.message}（iPhone 要先「添加到主屏幕」，并且要 HTTPS）`);
    }
  };
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return html`<p class="mute">这个浏览器收不了推送通知。</p>`;
  return html`<div class="row"><button onClick=${on}>在这台设备上收通知</button><span class="mute">${state}</span></div>`;
}

function Login({ error }) {
  const [t, setT] = useState("");
  return html`<main>
    <h2>Retinuum</h2>
    ${error && html`<p>${error}</p>`}
    <p class="mute">贴配对链接（<code>pnpm gateway pair --name 这台设备</code> 打出来的）或令牌：</p>
    <form
      class="row"
      onSubmit=${async (e) => {
        e.preventDefault();
        const v = t.trim();
        const code = /\/pair#(.+)$/.exec(v)?.[1];
        // 贴的是配对链接：拿码换令牌；换不成就留在这页，不把链接当令牌存
        if (code ? await pair(code) : (localStorage.setItem(TOKEN, v), true)) location.replace("/");
      }}
    >
      <input type="password" value=${t} onInput=${(e) => setT(e.target.value)} placeholder="配对链接或令牌" />
      <button class="primary">进</button>
    </form>
  </main>`;
}

function App() {
  const token = localStorage.getItem(TOKEN);
  const [st, setSt] = useState({});
  const [tab, setTab] = useState(location.pathname.startsWith("/approve/") ? "approvals" : "chat");
  const focus = Number(location.pathname.split("/approve/")[1]) || 0;
  const [persona, setPersona] = useState("main");
  const [view, setView] = useState();
  const [pending, setPending] = useState([]);
  const [personas, setPersonas] = useState([]);
  const gw = useMemo(() => token && gateway(token, (x) => setSt((s) => ({ ...s, ...x, offline: x.offline ?? (x.ready ? false : s.offline) }))), [token]);
  useEffect(() => {
    if (!st.ready) return;
    setPending(st.ready.pending);
    setPersonas(st.ready.personas);
  }, [st.ready]);
  useEffect(() => st.personas && setPersonas(st.personas), [st.personas]);
  useEffect(
    () =>
      gw?.on((ev) => {
        if (ev.type === "approval") setPending((p) => [...p.filter((a) => a.n !== ev.approval.n), ev.approval]);
        if (ev.type === "event" && ev.event.type === "approval/answered") setPending((p) => p.filter((a) => !(a.seq === ev.event.requestSeq && a.key.persona === ev.key.persona && a.key.thread === ev.key.thread)));
      }),
    [gw],
  );
  if (!token || st.unauthorized) return html`<${Login} error=${st.error} />`;
  if (!st.ready) return html`<main class="mute">${st.offline ? "连不上网关，在重试…" : "连接中…"}</main>`;
  if (st.ready.role !== "owner") return html`<${Login} error="这个令牌不是主人的" />`;
  const owner = st.ready.owner;
  const key = { persona, thread: "owner-dm", trust: owner };
  const tabs = [
    ["chat", "聊天"],
    ["approvals", `审批${pending.length ? ` (${pending.length})` : ""}`],
    ["threads", "线"],
    ["personas", "分身"],
    ["channels", "渠道"],
    ["vault", "密钥"],
    ["spend", "花费"],
  ];
  return html`<div>
    <header>
      <b>Retinuum</b>
      ${st.offline && html`<span class="mute">断线重连中…</span>`}
      ${st.ready.protocol !== PROTOCOL && html`<button onClick=${() => location.reload()}>网关升级了，点这里刷新</button>`}
      <nav class="row">${tabs.map(([k, label]) => html`<button aria-current=${tab === k} onClick=${() => (setTab(k), setView(undefined))}>${label}</button>`)}</nav>
    </header>
    <main>
      ${tab === "chat" &&
      html`<div class="row"><select value=${persona} onChange=${(e) => setPersona(e.target.value)}>${personas.map((p) => html`<option value=${p.id}>${p.id}</option>`)}</select>
          <button onClick=${() => confirm(`替你给 ${persona} 发这句话：\n${DAILY_SUMMARY}`) && gw.call({ type: "send", key, text: DAILY_SUMMARY })}>开启每日总结</button></div>
        <${Thread} gw=${gw} tkey=${key} />`}
      ${tab === "approvals" && html`<${Approvals} gw=${gw} pending=${pending} focus=${focus} />`}
      ${tab === "threads" &&
      (view
        ? html`<div><button onClick=${() => setView(undefined)}>← 返回</button> <span class="mute">${view.persona} / ${view.thread}（只读）</span><${Thread} gw=${gw} tkey=${{ ...view, trust: owner }} readOnly /></div>`
        : html`<${Threads} gw=${gw} open=${setView} />`)}
      ${tab === "personas" && html`<${Personas} gw=${gw} personas=${personas} />`}
      ${tab === "channels" && html`<${Channels} gw=${gw} />`}
      ${tab === "vault" && html`<${Vault} gw=${gw} personas=${personas} />`}
      ${tab === "spend" && html`<${Spend} gw=${gw} ready=${st.ready} />`}
    </main>
  </div>`;
}

/** 一次性配对码换这台设备的令牌；成功返回 true。 */
async function pair(code) {
  const res = await fetch("/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  if (!res.ok) return alert((await res.json().catch(() => ({}))).error ?? "配对没成功"), false;
  localStorage.setItem(TOKEN, (await res.json()).token);
  return true;
}

if (location.pathname === "/pair" && location.hash.length > 1) {
  const code = location.hash.slice(1);
  history.replaceState(null, "", "/"); // 码别留在地址栏和历史里
  await pair(code);
}
render(html`<${App} />`, document.getElementById("app"));
