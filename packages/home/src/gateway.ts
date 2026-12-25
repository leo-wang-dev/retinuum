/**
 * 网关：把一个常驻的 Home 经 WebSocket 给客户端（终端、渠道连接器）用。
 * 协议就是 Home 的几个动作和事件流，JSON 一条一帧：
 * - 客户端第一帧 {type:"hello", token}；口令不对就断开。
 * - 之后发 {id, type:"send"|"answer"|"abort"|"new-persona", …}，每条回一个 {type:"reply", id, ok, …}。
 * - 服务端推 {type:"ready", …}（连上时：分身、在等的审批）和 {type:"home", event}（Home 的每个事件）。
 * 令牌分角色（clients.ts）：owner 能做一切；adapter 只能碰自己前缀下的线、只收那几条线的事件；node 是设备。
 * HTTP 和 WebSocket 同一个端口（Tailscale Serve 只代理一个端口；控制台同源不用 CORS），HTTP 路由由调用方给。默认只听本机。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { HarnessEvent, ThreadKey } from "@retinuum/core";
import type { SendOptions } from "@retinuum/loop";
import { personaTemplates, type Persona } from "@retinuum/persona";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { join, resolve } from "node:path";
import { gatewayToken } from "./boot.ts";
import { openClients, RESERVED_PREFIXES, revoked, type ClientRecord, type ClientRole, type ClientScope, type Clients } from "./clients.ts";
import { createPairing } from "./pairing.ts";
import { parseCapabilities, type Devices, type NodeLink, type NodeResult } from "./devices.ts";
import { CONNECTORS, type ChannelStatus } from "./connectors.ts";
import { keepTurn, turnOf, type AnswerResult, type Approval, type Home, type HomeEvent, type TurnDone } from "./index.ts";

export type ClientMsg =
  | { type: "hello"; token: string }
  | { id: number; type: "send"; key: ThreadKey; text: string; opts?: SendOptions }
  | { id: number; type: "answer"; key: ThreadKey; seq: number; choice: "once" | "always" | "deny" }
  | { id: number; type: "abort"; key: ThreadKey }
  | { id: number; type: "new-persona"; persona: string; instructions: string }
  /** 主人才能读：有哪些线、某条线的日志（控制台用）。 */
  | { id: number; type: "threads" }
  | { id: number; type: "status" }
  | { id: number; type: "history"; persona: string; thread: string; before?: number; limit?: number }
  /** 主人给这台设备要一把 node 令牌（名字 <这把 owner 令牌的名字>-node，换掉旧的）：手机 App 开「设备节点」时用。 */
  | { id: number; type: "node-token" }
  /** 主人在控制台「添加设备」：生成一次性配对码（和 pnpm gateway pair 一样，10 分钟、用一次）。 */
  | { id: number; type: "pair-device"; name: string }
  /** 主人在控制台看所有令牌（设备、渠道连接器等；不含哈希），吊销其中一个（正连着的立刻断开）。 */
  | { id: number; type: "devices" }
  | { id: number; type: "revoke"; name: string }
  /** node：报上能力（devices.ts）；回调用结果。 */
  | { type: "node/advertise"; capabilities: unknown }
  | NodeResult
  /** 主人才能读写：分身的工具白名单和每天预算（set 不给就只读）。 */
  | { id: number; type: "persona-config"; persona: string; set?: { tools?: string[] | null; dailyUsd?: number | null } }
  /** 分身模板（控制台「新建分身」选一个，填进做法）。 */
  | { id: number; type: "persona-templates" }
  /** 密钥仓库（主人才能用）：值只进不出——列表只有名字和时间，录入后不回显。 */
  | { id: number; type: "vault-list" }
  | { id: number; type: "vault-set"; name: string; value: string; persona?: string; revoke?: { url: string; method?: string; headers?: Record<string, string>; body?: string } }
  | { id: number; type: "vault-delete"; name: string }
  /** 主人才能读：现在连着的客户端（名字、角色、连上的时间、渠道自报的状态），和有哪些渠道连接器、怎么启动。 */
  | { id: number; type: "clients" }
  | { id: number; type: "connectors" }
  /** 渠道连接器连上后自报状态（用网关口令连的，所以是 owner 角色）；之后发送出错时再报。 */
  | ({ id: number; type: "channel-status" } & ChannelStatus);

export type ServerMsg =
  /** client：令牌的名字（网关给 adapter 的 msgId 加的前缀就是它）；scope：adapter 的范围（桥据此知道自己的线前缀）。 */
  | { type: "ready"; protocol: number; role: ClientRole; client: string; scope?: ClientScope; owner: ThreadKey["trust"]; personas: Persona[]; pending: Approval[]; recent: TurnDone[]; memory: boolean; sandbox: boolean; data?: string }
  | { type: "home"; event: HomeEvent }
  /** 给 node：调它的一个能力，回 node/result。 */
  | { type: "node/invoke"; id: string; capability: string; args: unknown }
  /** 每条回复都带上最新的分身列表：分身随时可能被模型写出来，客户端据此更新。 */
  | { type: "reply"; id: number; ok: true; value?: unknown; personas: Persona[] }
  | { type: "reply"; id: number; ok: false; error: string; personas: Persona[] };

/** 协议版本：改了消息格式就加一，客户端（控制台的缓存）对不上时提示刷新。 */
export const PROTOCOL = 2;

const isKey = (k: unknown): k is ThreadKey => {
  const x = k as ThreadKey;
  return !!x && typeof x.persona === "string" && typeof x.thread === "string" && !!x.trust && typeof x.trust.kind === "string" && typeof x.trust.id === "string";
};
const ID = /^[\w.@-]{1,128}$/;
/** adapter 送来的 msgId（会进日志、拼进回执）。 */
const MSG_ID = /^[\w.:-]{1,128}$/;
/** 客户端落后太多（不读、被挂起）：先不给它发流式片段，再多就断开它，网关的内存不跟着涨。 */
const SKIP_DELTAS_BYTES = 1 << 20;
const DROP_CLIENT_BYTES = 32 << 20;

/** HTTP 路由（同一个端口）：处理了返回 true。 */
export type Route = (ctx: HttpCtx) => Promise<boolean> | boolean;
export interface HttpCtx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  home: Home;
  /** Authorization: Bearer <令牌> 对应的客户端；不对时记一次失败（限流）。对的令牌超了限也认。 */
  auth(): ClientRecord | undefined;
  /** 全部 adapter 的令牌记录（keyAs 据此认线归谁）。 */
  clients(): ClientRecord[];
  /** 别的认证（webhook 签名等）没过：记一次失败，和令牌错一起限流。 */
  fail(): void;
  /** 读请求体，超过 limit 字节就抛错（并回 413）。 */
  body(limit?: number): Promise<Buffer>;
  json(code: number, value: unknown, headers?: Record<string, string>): void;
}

/**
 * 认证失败限流：同一个来源 60 秒内错 20 次，之后 60 秒里没过认证的一律 429（回 401 的改成 429）。本机来的也算：
 * 经过 Tailscale Serve 之类的代理，所有请求看起来都是 127.0.0.1——所以带对的令牌、签名对的 webhook 超了限照样放行，
 * 不然 20 个垃圾请求就把主人自己也锁在外面。令牌是 192 位随机数，猜不中；限流只为挡噪音、省 CPU。
 * 来源太多时挤掉最早的那个（不整个清空：换着 IP 来的不能借此把计数清零）。
 */
function failGate() {
  const fails = new Map<string, { n: number; since: number }>();
  return {
    blocked(ip: string) {
      const f = fails.get(ip);
      if (!f) return false;
      if (Date.now() - f.since > 60_000) return void fails.delete(ip), false;
      return f.n >= 20;
    },
    fail(ip: string) {
      const f = fails.get(ip);
      if (!f || Date.now() - f.since > 60_000) fails.set(ip, { n: 1, since: Date.now() });
      else f.n++;
      if (fails.size > 10_000) fails.delete(fails.keys().next().value!);
    },
  };
}

/**
 * adapter 收得到的事件（白名单）：只有自己那几条线的做完的轮、流式文字、一句「在等主人批」（不带参数；带线：一个桥开着好几条线时知道是哪条）。
 * 主人域的再加工具调用和结果（是主人自己的工具，ACP 要显示）。快照（系统提示词、家里的事实、路径）、记忆、模型请求、思考一律不给。
 */
function forAdapter(e: HomeEvent, mine: (k: ThreadKey) => boolean, owner: boolean): HomeEvent | undefined {
  if (e.type === "turn-done") return mine(e.turn.key) ? e : undefined;
  if (e.type === "approval") return mine(e.approval.key) ? { type: "notice", text: `这一步在等主人批（#${e.approval.n}）`, key: e.approval.key } : undefined;
  if (e.type === "delta") return mine(e.key) && e.delta.kind === "text" ? e : undefined;
  if (e.type === "event") return owner && mine(e.key) && (e.event.type === "tool/call" || e.event.type === "tool/result") ? e : undefined;
  return undefined; // notice：全家的提醒，可能带别处的事
}

/**
 * 限流按的客户端地址。反代后面（RETINUUM_TRUST_PROXY=1）按 X-Forwarded-For 的最右一跳：那是紧挨着的代理亲眼看到的地址；
 * 左边的几跳是客户端自己能写的，信了就能每次换个假 IP 绕过限流。没开时代理后面所有失败共用一个桶。
 * 只有连进来的是本机（代理和网关在同一台机器上）才看这个头：网关听在别的地址上时，直接连进来的人也能写它（第 12–13 块评审 #10）。
 */
export function clientIp(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? "";
  const loopback = /^(127\.|::1$|::ffff:127\.)/.test(peer);
  const hop = process.env.RETINUUM_TRUST_PROXY === "1" && loopback ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim() : "";
  return hop || peer || "?";
}

export async function serveGateway(
  home: Home,
  o: { token: string; port?: number; host?: string; clients?: Clients; routes?: Route[]; devices?: Devices },
): Promise<{ port: number; close(): Promise<void> }> {
  const clients = o.clients ?? openClients(home.dataDir ?? "", o.token);
  const gate = failGate();

  const server = createServer((req, res) => void route(req, res).catch(() => !res.headersSent && (res.writeHead(500).end(), undefined)));
  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://gateway");
    const ip = clientIp(req);
    const over = gate.blocked(ip); // 进来时已经超了限：这次再没过认证就回 429
    const json = (code: number, value: unknown, headers: Record<string, string> = {}) => {
      if (code === 401 && over) return void res.writeHead(429, { "content-type": "application/json; charset=utf-8", "retry-after": "60" }).end(JSON.stringify({ error: "认证失败太多次，过一分钟再试" }));
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }).end(JSON.stringify(value));
    };
    const ctx: HttpCtx = {
      req,
      res,
      url,
      home,
      json,
      fail: () => gate.fail(ip),
      clients: () => clients.list(),
      auth() {
        const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
        const c = m ? clients.check(m[1]!) : undefined;
        if (!c) gate.fail(ip);
        return c;
      },
      async body(limit = 1 << 20) {
        const chunks: Buffer[] = [];
        let n = 0;
        const timer = setTimeout(() => req.destroy(), 30_000);
        try {
          for await (const c of req as AsyncIterable<Buffer>) {
            n += c.length;
            if (n > limit) {
              json(413, { error: "请求体太大" });
              req.destroy();
              throw new Error("too large");
            }
            chunks.push(c);
          }
        } finally {
          clearTimeout(timer);
        }
        return Buffer.concat(chunks);
      },
    };
    for (const r of o.routes ?? []) if (await r(ctx)) return;
    json(404, { error: "没有这个地址" });
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(o.port ?? 0, o.host ?? "127.0.0.1", () => ok()));

  const send = (ws: WsSocket, m: ServerMsg) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > DROP_CLIENT_BYTES) return ws.terminate();
    if (ws.bufferedAmount > SKIP_DELTAS_BYTES && m.type === "home" && m.event.type === "delta") return;
    ws.send(JSON.stringify(m));
  };
  // 心跳：30 秒没回 pong 的连接（对面死了、网络半开）断掉
  const alive = new WeakMap<WsSocket, boolean>();
  const who = new Map<WsSocket, ClientRecord>();
  // 每个连接什么时候连上的、渠道自报的状态（只在内存里：连接断了就没了）
  const conns = new Map<WsSocket, { since: string; channel?: ChannelStatus }>();
  const beat = setInterval(() => {
    for (const c of wss.clients) {
      if (alive.get(c) === false) {
        c.terminate();
        continue;
      }
      alive.set(c, false);
      c.ping();
    }
  }, 30_000);
  beat.unref();
  // 吊销（命令行改 clients.json）后，这把令牌正连着的立刻断开
  // （每次都比：同一进程里吊销的，文件的修改时间已经被自己记下，看不出「变了」）
  const sweep = setInterval(() => {
    clients.reload();
    for (const [ws, c] of who) if (revoked(clients.list(), c)) ws.close(4003, "revoked");
  }, 2000);
  sweep.unref();

  wss.on("connection", (ws: WsSocket, req: IncomingMessage) => {
    let unsub: (() => void) | undefined;
    let client: ClientRecord | undefined;
    let node: NodeLink | undefined;
    alive.set(ws, true);
    ws.on("pong", () => alive.set(ws, true));
    // 帧超过 maxPayload（设备回的结果太大等）：ws 自己以 1009 关掉这条连接，再发 error；没人接 error 的话整个网关进程会崩
    ws.on("error", () => {});
    // 连上来 5 秒内不报口令就断
    const timer = setTimeout(() => ws.close(4001, "hello timeout"), 5000);
    ws.on("close", () => {
      clearTimeout(timer);
      who.delete(ws);
      conns.delete(ws);
      unsub?.();
      node?.detach(); // 在等这台设备的调用立刻失败
    });
    ws.on("message", (raw) => void handle(raw).catch(() => ws.close(4000, "bad message"))); // 处理里任何错都只断这一个连接，不打崩网关
    const prefixOf = () => client?.scope?.threadPrefix ?? "";
    const mine = (k: ThreadKey) => k.thread.startsWith(prefixOf());
    const handle = async (raw: unknown) => {
      let m: ClientMsg;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return ws.close(4000, "bad json");
      }
      if (!m || typeof m !== "object") return ws.close(4000, "bad message");
      if (!client) {
        const c = m.type === "hello" ? clients.check(m.token) : undefined;
        if (!c) {
          gate.fail(clientIp(req));
          return ws.close(4003, "bad token");
        }
        client = c;
        who.set(ws, c);
        conns.set(ws, { since: new Date().toISOString() });
        clearTimeout(timer);
        const owner = c.role === "owner";
        unsub = home.subscribe((event) => {
          const e = owner ? event : c.role === "adapter" ? forAdapter(event, mine, c.scope?.trust === "owner") : undefined;
          if (e) send(ws, { type: "home", event: e });
        });
        send(ws, {
          type: "ready",
          protocol: PROTOCOL,
          role: c.role,
          client: c.name,
          ...(c.scope ? { scope: c.scope } : {}),
          owner: home.ownerDm("main").trust,
          personas: home.personas(),
          pending: owner ? home.pending() : [],
          recent: owner ? home.recentTurns() : c.role === "adapter" ? home.recentTurns().filter((t) => mine(t.key)) : [],
          ...(owner ? { data: home.dataDir } : {}),
          memory: home.memory,
          sandbox: home.sandbox,
        });
        return;
      }
      if (client.role === "node" && (m.type === "node/advertise" || m.type === "node/result")) {
        if (!o.devices) return;
        if (m.type === "node/result") return node?.result(m);
        // 能力表不合格：断开这条连接（App 是自己的，格式错了是 bug）
        let caps;
        try {
          caps = parseCapabilities(m.capabilities);
        } catch {
          return ws.close(4000, "bad capabilities");
        }
        node?.detach();
        node = o.devices.attach(client.name, caps, (x) => send(ws, x));
        return;
      }
      if (m.type === "hello" || m.type === "node/advertise" || m.type === "node/result" || typeof m.id !== "number") return;
      const reply = (r: { ok: true; value?: unknown } | { ok: false; error: string }) => send(ws, { type: "reply", id: m.id, ...r, personas: home.personas() } as ServerMsg);
      try {
        if (m.type === "channel-status" && client.role === "owner") {
          if (typeof m.channel !== "string" || !/^[a-z0-9]{1,32}$/.test(m.channel)) throw new Error("channel-status 要 channel（小写字母和数字）");
          const prev = conns.get(ws)?.channel;
          const error = typeof m.error === "string" ? m.error.slice(0, 300) : prev?.error;
          conns.set(ws, {
            since: conns.get(ws)?.since ?? new Date().toISOString(),
            channel: { channel: m.channel, push: !!m.push, owner: !!m.owner, ...(error ? { error, errorAt: typeof m.error === "string" ? new Date().toISOString() : prev?.errorAt } : {}) },
          });
          return reply({ ok: true });
        }
        if (client.role === "owner") reply({ ok: true, value: await ownerCall(m, client) });
        else if (client.role === "adapter") reply({ ok: true, value: await adapterCall(client, m) });
        else throw new Error("设备节点不能发这个");
      } catch (err) {
        reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    };
  });

  const ownerCall = async (m: Exclude<ClientMsg, { type: "hello" } | { type: "node/advertise" } | NodeResult>, c: ClientRecord): Promise<unknown> => {
    if (m.type === "send") {
      if (!isKey(m.key) || typeof m.text !== "string") throw new Error("send 要 key 和 text");
      return home.send(m.key, m.text, m.opts);
    }
    if (m.type === "answer") {
      if (!isKey(m.key) || typeof m.seq !== "number" || !["once", "always", "deny"].includes(m.choice)) throw new Error("answer 要 key、seq、choice");
      return home.answerAsync(m.key, m.seq, m.choice);
    }
    if (m.type === "abort") {
      if (!isKey(m.key)) throw new Error("abort 要 key");
      return void (await home.abort(m.key));
    }
    if (m.type === "new-persona") {
      if (typeof m.persona !== "string" || typeof m.instructions !== "string") throw new Error("new-persona 要 persona 和 instructions");
      return void (await home.newPersona(m.persona, m.instructions));
    }
    if (m.type === "threads") return listThreads(home.dataDir);
    if (m.type === "status") return home.spend ? await home.spend() : undefined;
    if (m.type === "history") {
      if (!ID.test(m.persona) || !ID.test(m.thread)) throw new Error("history 要 persona 和 thread");
      return readHistory(home.dataDir, m.persona, m.thread, m.before, m.limit);
    }
    if (m.type === "pair-device") {
      if (!home.dataDir) throw new Error("这个网关不能配对");
      return { code: createPairing(home.dataDir, String(m.name)) };
    }
    if (m.type === "devices") return clients.list().map(({ name, role, scope, created }) => ({ name, role, created, ...(scope ? { threadPrefix: scope.threadPrefix } : {}) }));
    if (m.type === "revoke") {
      if (typeof m.name !== "string") throw new Error("revoke 要 name");
      const ok = clients.revoke(m.name);
      for (const [ws, c] of who) if (revoked(clients.list(), c)) ws.close(4003, "revoked");
      return { revoked: ok };
    }
    if (m.type === "node-token") {
      const name = `${c.name}-node`;
      // 只换掉这个名字原来的 node 令牌；名字被别的角色占着就不给（不然会顶掉那把）
      const had = clients.list().find((r) => r.name === name);
      if (had && had.role !== "node") throw new Error(`${name} 已经是一把 ${had.role} 令牌的名字了，要不到设备令牌`);
      return { name, token: clients.add(name, "node", undefined, { replace: true }) };
    }
    if (m.type === "persona-templates") return personaTemplates();
    if (m.type === "connectors") return CONNECTORS;
    if (m.type === "clients")
      return [...conns].flatMap(([ws, c]) => {
        const r = who.get(ws);
        return r ? [{ name: r.name, role: r.role, since: c.since, ...(c.channel ? { channel: c.channel } : {}) }] : [];
      });
    if (m.type === "vault-list" || m.type === "vault-set" || m.type === "vault-delete") {
      const v = home.vault;
      if (!v) throw new Error("这个网关没有密钥仓库");
      if (m.type === "vault-list") return { backend: v.backend, items: v.list() };
      if (typeof m.name !== "string") throw new Error(`${m.type} 要 name`);
      if (m.type === "vault-delete") return v.delete(m.name);
      // 出错信息里不带值
      if (typeof m.value !== "string" || !m.value) throw new Error("vault-set 要 value");
      if (m.persona !== undefined && !home.personas().some((p) => p.id === m.persona)) throw new Error(`没有分身 ${m.persona}`);
      const r = m.revoke;
      if (r !== undefined && (typeof r !== "object" || r === null || typeof r.url !== "string" || !/^https?:\/\//.test(r.url))) throw new Error("吊销请求要 url（http/https）");
      v.set(m.name, { value: m.value, ...(r ? { revoke: { url: r.url, ...(r.method ? { method: String(r.method) } : {}), ...(r.headers ? { headers: r.headers } : {}), ...(r.body !== undefined ? { body: String(r.body) } : {}) } } : {}) }, m.persona);
      return { name: m.name };
    }
    if (m.type === "persona-config") {
      if (!home.personaConfig) throw new Error("这个网关不支持分身设置");
      if (typeof m.persona !== "string" || (m.set !== undefined && (typeof m.set !== "object" || m.set === null))) throw new Error("persona-config 要 persona（和可选的 set）");
      return home.personaConfig(m.persona, m.set && { tools: m.set.tools, dailyUsd: m.set.dailyUsd });
    }
    throw new Error(`不认识的 type ${(m as { type: string }).type}`);
  };

  /** adapter：只能往自己前缀下的线投消息、叫停这些线；trust、来源、沾染由网关按它的范围定，不信它送来的。 */
  const adapterCall = async (c: ClientRecord, m: Exclude<ClientMsg, { type: "hello" } | { type: "node/advertise" } | NodeResult>): Promise<unknown> => {
    const k = m as { key?: Partial<ThreadKey> };
    if (m.type === "send") {
      if (typeof m.text !== "string") throw new Error("send 要 text");
      if (m.opts?.msgId !== undefined && (typeof m.opts.msgId !== "string" || !MSG_ID.test(m.opts.msgId))) throw new Error("msgId 只能是 1-128 个字母、数字、_ . : -");
      return sendAs(home, c, String(k.key?.persona), String(k.key?.thread), m.text, m.opts?.msgId, clients.list());
    }
    if (m.type === "abort") return void (await home.abort(keyAs(home, c, String(k.key?.persona), String(k.key?.thread), clients.list())));
    throw new Error(`${c.role} 不能 ${m.type}`);
  };

  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>((ok) => {
        clearInterval(beat);
        clearInterval(sweep);
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

/**
 * 某个客户端能用的线：adapter 只能用自己前缀下的；主人（没有范围）的协议调用走 owner 域。
 * trust 由网关定：主人域的给主人的 trust，访客域的是 <客户端名>:<前缀后面那段>。
 * all：全部令牌记录。一条线归前缀最长的那个客户端（clients.json 里有旧版本留下的重叠前缀时，短的碰不了长的那些线）；
 * adapter 也碰不了保留的线（主人令牌的 openai-/a2a-、主人私聊、渠道的线）。
 */
export function keyAs(home: Home, c: ClientRecord, persona: string, thread: string, all: ClientRecord[] = []): ThreadKey {
  const prefix = c.scope?.threadPrefix ?? "";
  if (c.role === "node") throw new Error("设备节点不能发消息");
  if (!ID.test(thread) || !thread.startsWith(prefix)) throw new Error(`只能用 ${prefix} 开头的线`);
  if (c.role === "adapter" && RESERVED_PREFIXES.some((p) => thread.startsWith(p))) throw new Error(`${thread} 是保留的线`);
  const owner = all.find((r) => r.name !== c.name && r.scope && thread.startsWith(r.scope.threadPrefix) && r.scope.threadPrefix.length >= prefix.length);
  if (owner) throw new Error(`${thread} 归 ${owner.name} 管`);
  if (!home.personas().some((p) => p.id === persona)) throw new Error(`没有分身 ${persona}`);
  if (c.role === "adapter" && thread === "owner-dm") throw new Error("不能用主人私聊");
  const trust = !c.scope || c.scope.trust === "owner" ? home.ownerDm(persona).trust : { kind: "visitor" as const, id: `${c.name}:${thread.slice(prefix.length)}` };
  return { persona, thread, trust };
}

/**
 * 替一个客户端投消息：来源和沾染按它的范围定——主人域默认算「事件、外部内容」（调用方是主人自己的 Agent，
 * 但它可能刚读过恶意内容：这一轮往外发要主人批），asOwner 时算主人原话；访客域算渠道来的外人。
 * 一律 followUp（不插进正在跑的一轮）。msgId 加上客户端名做前缀，不会和别家的撞。
 */
export function sendAs(home: Home, c: ClientRecord, persona: string, thread: string, text: string, msgId?: string, all: ClientRecord[] = []): Promise<boolean> {
  const key = keyAs(home, c, persona, thread, all);
  const owner = !c.scope || c.scope.trust === "owner";
  const asOwner = c.role === "owner" || (owner && !!c.scope?.asOwner);
  return home.send(key, text, { source: asOwner ? "owner" : owner ? "event" : "channel", external: !asOwner, mode: "followUp", ...(msgId ? { msgId: `${c.name}:${msgId}` } : {}) });
}

/**
 * 等某条消息所在的那一轮做完（按 msgId 认，不认「下一个做完的轮」：中间可能插着定时任务）。超时返回 undefined。
 * 给了 key 时只认这条线上的（msgId 只在一条线里去重：同一个编号投到别的线是另一件事）。
 */
export function waitTurn(home: Home, msgId: string, ms: number, signal?: AbortSignal, key?: Pick<ThreadKey, "persona" | "thread">): Promise<TurnDone | undefined> {
  const hit = (t: TurnDone) => t.msgIds.includes(msgId) && (!key || (t.key.persona === key.persona && t.key.thread === key.thread));
  const done = home.recentTurns().find(hit);
  if (done || signal?.aborted) return Promise.resolve(done);
  return new Promise((ok) => {
    const finish = (t?: TurnDone) => {
      clearTimeout(timer);
      unsub();
      signal?.removeEventListener("abort", onAbort);
      ok(t);
    };
    const onAbort = () => finish(undefined);
    const unsub = home.subscribe((e) => e.type === "turn-done" && hit(e.turn) && finish(e.turn));
    const timer = setTimeout(() => finish(undefined), ms);
    signal?.addEventListener("abort", onAbort);
  });
}

/**
 * 重发（收件箱说见过这个 msgId）时那一轮的下落：做完的轮早被挤出 recentTurns（只留 200 个）也能从线的日志里找回来。
 * 返回做完的轮；"pending"：还排着或还在跑（接着等）；undefined：日志里没有（说不清，别干等）。
 */
export function findTurn(home: Home, key: ThreadKey, msgId: string): TurnDone | "pending" | undefined {
  const done = home.recentTurns().find((t) => t.msgIds.includes(msgId) && t.key.persona === key.persona && t.key.thread === key.thread);
  if (done) return done;
  const all = readLog(home.dataDir, key.persona, key.thread);
  const q = all.findLast((e) => e.type === "inbox/queued" && e.msgId === msgId);
  if (!q) return undefined;
  const r = all.find((e) => e.type === "inbox/received" && e.queuedSeq === q.seq);
  const end = r && all.find((e): e is Extract<HarnessEvent, { type: "turn/end" }> => e.type === "turn/end" && e.turn === r.turn);
  return end ? turnOf(key, end, all) : "pending";
}

/** 一条线的整份日志（只读；写到一半的最后一行跳过）。 */
function readLog(data: string | undefined, persona: string, thread: string): HarnessEvent[] {
  const file = data && join(data, "threads", persona, `${thread}.jsonl`);
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as HarnessEvent] : [];
      } catch {
        return [];
      }
    });
}

/** 有哪些线：data/threads/<分身>/<线>.jsonl，按最近改动排。 */
export function listThreads(data: string | undefined): { persona: string; thread: string; updated: string }[] {
  if (!data) return [];
  const root = join(data, "threads");
  const out: { persona: string; thread: string; updated: string; t: number }[] = [];
  for (const persona of existsSync(root) ? readdirSync(root) : [])
    for (const f of readdirSync(join(root, persona), { withFileTypes: true }))
      if (f.isFile() && f.name.endsWith(".jsonl")) {
        const t = statSync(join(root, persona, f.name)).mtimeMs;
        out.push({ persona, thread: f.name.slice(0, -6), updated: new Date(t).toISOString(), t });
      }
  return out.sort((a, b) => b.t - a.t).map(({ t: _t, ...r }) => r);
}

/** 一条线的日志（只读）：seq 小于 before 的最后 limit 条（最多 500）。 */
export function readHistory(data: string | undefined, persona: string, thread: string, before?: number, limit = 200): HarnessEvent[] {
  const events = readLog(data, persona, thread).filter((e) => before === undefined || e.seq < before);
  return events.slice(-Math.min(Math.max(1, limit), 500));
}

/** 客户端：连上网关，拿到一个和本地 Home 一样用的对象（stop 只断开连接，不停网关）。 */
/**
 * 连网关；连不上时每 2 秒再试，最多等 waitMs（默认 0：不等）。渠道进程用：网关重启的那几十秒里别急着退出
 * （退得太快，守护进程连续拉起几次失败后会放弃）。
 */
export async function connectGatewayWaiting(url: string, token: string, opts: { onClose?: (why: string) => void; waitMs?: number; log?: (s: string) => void } = {}): Promise<Home> {
  const end = Date.now() + (opts.waitMs ?? 0);
  for (let i = 0; ; i++) {
    try {
      return await connectGateway(url, token, opts);
    } catch (err) {
      if (Date.now() >= end || /4003|bad token/.test(String(err))) throw err;
      if (i === 0) opts.log?.(`网关还没起来，等它（最多 ${Math.round((opts.waitMs ?? 0) / 1000)} 秒）…`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

/** 连上网关得到的 Home，另带这把令牌是谁、范围是什么（协议桥用：它不知道自己的线前缀）。 */
export type GatewayHome = Home & { readonly client: string; readonly scope?: ClientScope };

export async function connectGateway(url: string, token: string, opts: { onClose?: (why: string) => void } = {}): Promise<GatewayHome> {
  const ws = new WebSocket(url);
  const listeners = new Set<(e: HomeEvent) => void>();
  const waiting = new Map<number, { ok(v: unknown): void; fail(e: Error): void }>();
  let next = 0;
  let personas: Persona[] = [];
  let pending: Approval[] = [];
  let recent: TurnDone[] = [];
  let ready!: Extract<ServerMsg, { type: "ready" }>;
  const opened = new Promise<void>((ok, fail) => {
    ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "hello", token } satisfies ClientMsg)));
    ws.addEventListener("error", () => fail(new Error(`连不上网关 ${url}`)));
    ws.addEventListener("close", (e) => {
      fail(new Error(`网关断开了（${e.code} ${e.reason}）`));
      for (const w of waiting.values()) w.fail(new Error("网关断开了"));
      waiting.clear();
      for (const fn of listeners) fn({ type: "notice", text: `和网关的连接断了（${e.code} ${e.reason}）` });
      opts.onClose?.(`${e.code} ${e.reason}`);
    });
    ws.addEventListener("message", (msg) => {
      const m = JSON.parse(String(msg.data)) as ServerMsg;
      if (m.type === "ready") {
        ready = m;
        personas = m.personas;
        pending = m.pending;
        recent = m.recent;
        ok();
      } else if (m.type === "home") {
        const e = m.event;
        if (e.type === "approval") pending.push(e.approval);
        if (e.type === "turn-done") {
          keepTurn(recent, e.turn);
        }
        if (e.type === "event" && e.event.type === "approval/answered") {
          const ev = e.event;
          pending = pending.filter((a) => !(a.key.persona === e.key.persona && a.key.thread === e.key.thread && a.seq === ev.requestSeq));
        }
        for (const fn of listeners) fn(e);
      } else if (m.type === "reply") {
        personas = m.personas;
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.ok) w?.ok(m.value);
        else w?.fail(new Error(m.error));
      }
    });
  });
  await opened;
  const call = (m: Record<string, unknown>) =>
    new Promise<unknown>((ok, fail) => {
      // 断了以后 send 会悄悄丢掉：直接报错，不让调用方永远等
      if (ws.readyState !== ws.OPEN) return fail(new Error("和网关的连接断了"));
      const id = ++next;
      waiting.set(id, { ok, fail });
      ws.send(JSON.stringify({ ...m, id }));
    });
  return {
    personas: () => personas,
    ownerDm: (persona) => ({ persona, thread: "owner-dm", trust: ready.owner }),
    newPersona: async (persona, instructions) => void (await call({ type: "new-persona", persona, instructions })),
    send: async (key, text, opts) => (await call({ type: "send", key, text, opts })) as boolean,
    answer(key, seq, choice) {
      // 按本地的「在等」判断（接口是同步的）；答了就先从本地去掉，同一张卡再点会说已经处理过
      const i = pending.findIndex((a) => a.key.persona === key.persona && a.key.thread === key.thread && a.seq === seq);
      if (i < 0 || ws.readyState !== ws.OPEN) return false;
      pending.splice(i, 1);
      void call({ type: "answer", key, seq, choice }).catch(() => {});
      return true;
    },
    answerAsync: async (key, seq, choice) => (await call({ type: "answer", key, seq, choice })) as AnswerResult,
    abort: async (key) => void (await call({ type: "abort", key })),
    channelStatus: (s) => void call({ type: "channel-status", ...s }).catch(() => {}),
    pending: () => [...pending],
    recentTurns: () => [...recent],
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    memory: ready.memory,
    sandbox: ready.sandbox,
    dataDir: ready.data,
    client: ready.client,
    scope: ready.scope,
    async stop() {
      ws.close();
    },
  };
}

/**
 * 渠道进程连网关：口令从 --data 读（不生成），网关没起来就等它（默认 2 分钟），连上后核对 --data 和网关是同一个目录
 * （不一致时附件和渠道记录会存到别处）。断开时调 onClose（渠道据此退出，交给守护进程重启）。
 */
export async function connectChannel(url: string, data: string, o: { onClose?: (why: string) => void; waitMs?: number; log?: (s: string) => void } = {}): Promise<Home> {
  const home = await connectGatewayWaiting(url, gatewayToken(data, { create: false }), { waitMs: 120_000, ...o });
  if (home.dataDir && resolve(home.dataDir) !== resolve(data)) {
    await home.stop();
    throw new Error(`--data ${resolve(data)} 和网关的数据目录 ${home.dataDir} 不一样：渠道要用网关的那个`);
  }
  return home;
}
