/**
 * 密钥仓库（设计文档 §5.7 完整版）：分身用得上密钥、但看不到它。
 * - 主人在控制台的表单里录入（网关 vault-set，值不回显、不进日志）；聊天里主人贴出来的、看着像密钥的，自动收进来。
 * - 存：macOS 用系统钥匙串（security 命令，不装原生依赖）；别的系统用 AES-256-GCM 加密的 data/vault.json，
 *   钥匙来自环境变量 RETINUUM_VAULT_KEY，没有就生成 data/vault.key（0600）。
 * - 用：工具参数里写 {{vault:名字}}（web_fetch 的 headers、body，bash 的 env），执行时由这里换成真值；
 *   工具输出里出现的真值换回 {{vault:名字}}，再记进日志、给模型看。只有主人的线能用；沾了外部内容的一轮用它要主人批。
 * - 删：可以带一个主人给的吊销请求（url、method、headers、body），删的时候先发出去。
 */
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { readJsonFile, writeJsonFile, type InboxSource, type ThreadKey } from "@retinuum/core";
import type { ToolDefinition, ToolOutput } from "@retinuum/loop";
import { DATA_SECRETS } from "@retinuum/sandbox";

/** 删密钥时发出去的吊销请求（主人给的；里面可以写 {{vault:这个名字}}，发之前换成真值）。 */
export interface Revoke {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}
export interface Secret {
  value: string;
  revoke?: Revoke;
}
/** 列表里给人看的：没有值。 */
export interface VaultMeta {
  name: string;
  created: string;
  /** 只给这个分身用（不填一家子都能用）。 */
  persona?: string;
  revocable: boolean;
  /** 读不出来（比如后来换了钥匙）：用不了，删掉重录。 */
  broken?: boolean;
}
export interface VaultStore {
  readonly backend: "keychain" | "file";
  list(): VaultMeta[];
  get(name: string): Secret | undefined;
  set(name: string, secret: Secret, persona?: string): void;
  delete(name: string): boolean;
}

export const VAULT_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const REF = /\{\{vault:([A-Za-z][A-Za-z0-9_.-]{0,63})\}\}/g;
export const vaultRef = (name: string) => `{{vault:${name}}}`;

type Index = Record<string, { created: string; persona?: string; revocable: boolean }>;
const metas = (idx: Index): VaultMeta[] =>
  Object.entries(idx)
    .map(([name, m]) => ({ name, created: m.created, revocable: m.revocable, ...(m.persona ? { persona: m.persona } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
const checkName = (name: string) => {
  if (!VAULT_NAME.test(name)) throw new Error("密钥名字要字母开头，只含字母、数字和 _ . -（最长 64）");
};

/** 文件版：data/vault.json，每条单独 AES-256-GCM 加密（名字当附加数据，挪到别的名字下解不开）。 */
export function fileVault(data: string, keyText = process.env.RETINUUM_VAULT_KEY): VaultStore {
  const file = join(data, "vault.json");
  const key = (() => {
    if (keyText) {
      const k = /^[0-9a-f]{64}$/i.test(keyText) ? Buffer.from(keyText, "hex") : Buffer.from(keyText, "base64");
      if (k.length !== 32) throw new Error("RETINUUM_VAULT_KEY 要是 32 字节（base64，或 64 位十六进制）");
      return k;
    }
    const kf = join(data, "vault.key");
    if (!existsSync(kf)) writeJsonFile(kf, randomBytes(32).toString("base64"), 0o600);
    chmodSync(kf, 0o600);
    return Buffer.from(JSON.parse(readFileSync(kf, "utf8")) as string, "base64");
  })();
  type Item = { created: string; persona?: string; revocable: boolean; iv: string; tag: string; data: string };
  const load = () => readJsonFile<Record<string, Item>>(file, () => ({}));
  const save = (all: Record<string, Item>) => writeJsonFile(file, all, 0o600);
  return {
    backend: "file",
    list: () => metas(load()),
    get(name) {
      const it = load()[name];
      if (!it) return undefined;
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(it.iv, "base64"));
      d.setAAD(Buffer.from(name));
      d.setAuthTag(Buffer.from(it.tag, "base64"));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(it.data, "base64")), d.final()]).toString("utf8")) as Secret;
    },
    set(name, secret, persona) {
      checkName(name);
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      c.setAAD(Buffer.from(name));
      const enc = Buffer.concat([c.update(JSON.stringify(secret), "utf8"), c.final()]);
      save({ ...load(), [name]: { created: new Date().toISOString(), ...(persona ? { persona } : {}), revocable: !!secret.revoke, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: enc.toString("base64") } });
    },
    delete(name) {
      const all = load();
      if (!all[name]) return false;
      delete all[name];
      save(all);
      return true;
    },
  };
}

/**
 * 钥匙串版（macOS）：值放在登录钥匙串里（服务名按数据目录区分），data/vault-index.json 只记名字和时间。
 * 写入经 `security -i` 的标准输入：值不出现在命令行参数里（ps 看不到）。值先转 base64，不用操心引号。
 */
export function keychainVault(data: string, service = `retinuum-vault:${createHash("sha256").update(realpathSync(data)).digest("hex").slice(0, 12)}`): VaultStore {
  const file = join(data, "vault-index.json");
  const load = () => readJsonFile<Index>(file, () => ({}));
  const sec = (args: string[], input?: string) => execFileSync("security", args, { input, stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 }).toString("utf8");
  const read = (name: string): Secret | undefined => {
    try {
      return JSON.parse(Buffer.from(sec(["find-generic-password", "-s", service, "-a", name, "-w"]).trim(), "base64").toString("utf8")) as Secret;
    } catch {
      return undefined;
    }
  };
  return {
    backend: "keychain",
    list: () => metas(load()),
    get: (name) => (load()[name] ? read(name) : undefined),
    set(name, secret, persona) {
      checkName(name);
      const b64 = Buffer.from(JSON.stringify(secret)).toString("base64");
      sec(["-i"], `add-generic-password -U -s "${service}" -a "${name}" -l "Retinuum ${name}" -w "${b64}"\n`);
      // security -i 出错也返回 0：读回来核对
      if (read(name)?.value !== secret.value) throw new Error("存进钥匙串没成功（钥匙串锁着？）");
      writeJsonFile(file, { ...load(), [name]: { created: new Date().toISOString(), ...(persona ? { persona } : {}), revocable: !!secret.revoke } }, 0o600);
    },
    delete(name) {
      const idx = load();
      try {
        sec(["delete-generic-password", "-s", service, "-a", name]);
      } catch {
        // 钥匙串里已经没有了
      }
      if (!idx[name]) return false;
      delete idx[name];
      writeJsonFile(file, idx, 0o600);
      return true;
    },
  };
}

/** 按平台挑：macOS 用钥匙串，别的用加密文件；RETINUUM_VAULT_BACKEND=file 强制用文件。 */
export function openVault(data: string): VaultStore {
  return process.platform === "darwin" && process.env.RETINUUM_VAULT_BACKEND !== "file" ? keychainVault(data) : fileVault(data);
}

// ---- 聊天里像密钥的文字 ----

/** 有固定前缀的（各家服务商的令牌格式）：认出来就算。 */
const KNOWN: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI、Anthropic（sk-ant-）、DashScope、DeepSeek……
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bxox[abprse]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /\bLTAI[A-Za-z0-9]{12,28}\b/g, // 阿里云 AccessKey ID
  /(?<=(?:access_?key_?secret|AccessKey\s*Secret)\W{0,4})[A-Za-z0-9]{30}(?![A-Za-z0-9])/gi, // 阿里云 AccessKey Secret（标明了的）
];
/** 阿里云 AccessKey Secret：30 位字母数字，没标明时只在同一段话里有 AccessKey ID 时才认。 */
const ALIYUN_ID = /\bLTAI[A-Za-z0-9]{12,28}\b/;
const ALIYUN_SECRET = /(?<![A-Za-z0-9_-])[A-Za-z0-9]{30}(?![A-Za-z0-9_-])/g;
/** 渠道的消息、会话、用户、文件 id（飞书 om_/oc_/ou_/on_、img_v3_/file_v3_，企微 wr/wm/wo 开头的 32 位，微信 wxid_，msg_）：不是密钥。 */
const CHANNEL_ID = /^(?:(?:om|oc|ou|on|msg|wxid)_|(?:img|file)_v\d+_|w[rmo][A-Za-z0-9_-]{30}$)/;
/** 「名字=值」里的名字像密钥（api_key、token、secret…）才认；别的（id=、file_key=、msgid=）是编号。 */
const SECRET_LABEL = /api_?key|access_?key|secret|token|passw|pwd|auth|credential|private/i;

/** 相邻字符在大写、小写、数字、符号之间换了几次（占比）：随机串约 0.6，驼峰命名的标识符约 0.2–0.4。 */
const switches = (s: string) => {
  const cls = (ch: string) => (/[A-Z]/.test(ch) ? 0 : /[a-z]/.test(ch) ? 1 : /[0-9]/.test(ch) ? 2 : 3);
  let n = 0;
  for (let i = 1; i < s.length; i++) if (cls(s[i]!) !== cls(s[i - 1]!)) n++;
  return n / (s.length - 1);
};
const count = (s: string, re: RegExp) => s.match(re)?.length ?? 0;

/**
 * 找出看着像密钥的片段（保守：宁可漏，不误伤正常的话）。
 * 没有前缀的：32 个字符以上、连成一串的字母数字（含 _ -），大写、小写、数字各至少 2 个，字符类别换得够勤（≥ 0.45，
 * 随机串 32 位时约 5% 认不出、64 位时约 0.5%；长的驼峰标识符、全大写常量名不会被认成密钥）。
 * 所以纯十六进制（git 提交号、sha256、UUID）不算；网址和路径里的（文档 id、data: 图片，没写协议的也算）、
 * 「名字=值」里名字不像密钥的（id=、file_key=）、渠道的消息和会话 id 也不算。阿里云 AccessKey 另有规则。
 */
export function detectSecrets(text: string): { start: number; end: number; value: string }[] {
  const hits: { start: number; end: number; value: string }[] = [];
  for (const re of KNOWN) for (const m of text.matchAll(re)) hits.push({ start: m.index!, end: m.index! + m[0].length, value: m[0] });
  for (const m of text.matchAll(/[A-Za-z0-9_-]{32,}/g)) {
    const v = m[0];
    const word = text.slice(text.slice(0, m.index!).search(/\S*$/)).match(/^\S*/)![0]; // 它所在的那个「词」（前后到空白为止）
    if (/:\/\/|^data:|base64,/.test(word)) continue;
    // 网址、路径里的（没写 https:// 的也算：带 / 的，或者「域名?…」「域名:端口」开头的）
    if (word.includes("/") || /^[\w-]+(\.[\w-]+)*\.[a-z]{2,}[?#:]/i.test(word)) continue;
    if (CHANNEL_ID.test(v)) continue;
    const label = /([A-Za-z_][\w.-]*)\s*[=:]\s*["']?$/.exec(text.slice(Math.max(0, m.index! - 64), m.index!))?.[1];
    if (label && !SECRET_LABEL.test(label)) continue;
    if (count(v, /[A-Z]/g) < 2 || count(v, /[a-z]/g) < 2 || count(v, /[0-9]/g) < 2 || switches(v) < 0.45) continue;
    hits.push({ start: m.index!, end: m.index! + v.length, value: v });
  }
  if (ALIYUN_ID.test(text)) for (const m of text.matchAll(ALIYUN_SECRET)) hits.push({ start: m.index!, end: m.index! + m[0].length, value: m[0] });
  // 重叠的只留先开始、更长的那个
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: typeof hits = [];
  for (const h of hits) if (!out.length || h.start >= out.at(-1)!.end) out.push(h);
  return out.filter((h) => text.slice(Math.max(0, h.start - 8), h.start) !== "{{vault:");
}

// ---- 运行时：收、换、擦 ----

export interface Vault {
  readonly backend: VaultStore["backend"];
  list(): VaultMeta[];
  set(name: string, secret: Secret, persona?: string): void;
  /** 删；有吊销请求就先发出去，revoke 是结果（只有状态，不带对方的回应：回应里可能有密钥）。 */
  delete(name: string): Promise<{ deleted: boolean; revoke?: string }>;
  /**
   * 收到的一条消息：主人私聊里主人说的，像密钥的收进仓库、换成引用，末尾附一句说明；别人说的直接隐去。
   * 仓库里已有的值不管谁说的都换成引用。
   */
  inbound(key: ThreadKey, text: string, source: InboxSource, external: boolean): string;
  /** 给工具套上：参数里的引用执行时换成真值，输出里的真值换回引用；数据目录里的密钥文件（仓库的、网关的）文件工具碰不到。 */
  wrapTools(tools: ToolDefinition[]): ToolDefinition[];
  /** 系统提示里的事实：这条线能用哪些密钥、怎么引用（只给主人的线；仓库空的时候不写）。 */
  facts(key: ThreadKey): string;
}

/** 值至少这么长：再短的擦掉会误伤正常文字，而且擦了也护不住（猜得出来）。 */
const MIN_VALUE = 8;
const usable = (m: VaultMeta, persona: string) => !m.persona || m.persona === persona;
const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true });
/** 每个工具哪些参数里的引用会换成真值。 */
const SLOTS: Record<string, (a: Record<string, unknown>, sub: (s: string) => string) => Record<string, unknown>> = {
  web_fetch: (a, sub) => ({ ...a, ...(a.headers ? { headers: mapValues(a.headers, sub) } : {}), ...(typeof a.body === "string" ? { body: sub(a.body) } : {}) }),
  bash: (a, sub) => ({ ...a, ...(a.env ? { env: mapValues(a.env, sub) } : {}) }),
};
const mapValues = (o: unknown, f: (s: string) => string) => Object.fromEntries(Object.entries(o as Record<string, unknown>).map(([k, v]) => [k, typeof v === "string" ? f(v) : v]));
const refsIn = (name: string, args: unknown): string[] => {
  const slot = SLOTS[name];
  if (!slot || !args || typeof args !== "object") return [];
  const found: string[] = [];
  slot(args as Record<string, unknown>, (s) => (found.push(...[...s.matchAll(REF)].map((m) => m[1]!)), s));
  return found;
};
const FILE_TOOLS = new Set(["read", "write", "edit", "send_file"]);

/**
 * timezone：自动收的密钥名字里的日期按主人的时区；log：读不出来的条目记一笔（只有名字）；random：测试用，名字的后缀。
 */
export function createVault(store: VaultStore, o: { data: string; now?: () => Date; timezone?: string; log?: (s: string) => void; random?: () => string }): Vault {
  // 真值放在内存里（钥匙串每读一次起一个进程）：第一次用时全读一遍，之后只跟着这个进程的增删改。
  // 仓库只有这个进程在写；在钥匙串里手动改了要重启网关
  let cache: Map<string, string> | undefined;
  const broken = new Set<string>(); // 读不出来的（钥匙换了、钥匙串里没了）：跳过，别的照常用
  const values = () => {
    if (!cache) {
      cache = new Map();
      for (const m of store.list()) {
        let s: Secret | undefined;
        try {
          s = store.get(m.name);
        } catch {}
        if (typeof s?.value === "string") cache.set(m.name, s.value);
        else {
          broken.add(m.name);
          (o.log ?? console.error)(`密钥 ${m.name} 读不出来（钥匙换了？），先跳过；在控制台「密钥」里删掉重录`);
        }
      }
    }
    return cache;
  };
  const scrub = (text: string) => {
    let t = text;
    // 长的先换：一个值是另一个的一部分时不留半截
    for (const [name, v] of [...values()].filter(([, v]) => v.length >= MIN_VALUE).sort((a, b) => b[1].length - a[1].length)) t = t.split(v).join(vaultRef(name));
    return t;
  };
  const protectedFile = (cwd: string, p: unknown) => {
    if (typeof p !== "string") return false;
    const abs = resolve(cwd, p);
    // 解开符号链接：从最近的已存在的上级算（push/ 这样的子目录可能还没建）
    let real = abs;
    for (let cur = dirname(abs), tail = [basename(abs)]; ; tail.unshift(basename(cur)), cur = dirname(cur))
      try {
        real = join(realpathSync(cur), ...tail);
        break;
      } catch {
        if (dirname(cur) === cur) break;
      }
    const dir = (() => {
      try {
        return realpathSync(o.data);
      } catch {
        return resolve(o.data);
      }
    })();
    return [...DATA_SECRETS, "vault-index.json"].some((f) => relative(dir, real).toLowerCase() === f);
  };
  const set = (name: string, secret: Secret, persona?: string) => {
    if (typeof secret.value !== "string" || !secret.value) throw new Error("值不能是空的");
    if (secret.value.length < MIN_VALUE) throw new Error(`值太短：至少 ${MIN_VALUE} 个字符（太短的没法从输出里擦掉）`);
    const all = values();
    store.set(name, secret, persona);
    all.set(name, secret.value);
    broken.delete(name);
  };
  const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: o.timezone }).format(o.now?.() ?? new Date()).replaceAll("-", "");

  return {
    backend: store.backend,
    list: () => (values(), store.list().map((m) => (broken.has(m.name) ? { ...m, broken: true } : m))),
    set,
    async delete(name) {
      let s: Secret | undefined;
      try {
        s = store.get(name);
      } catch {} // 读不出来的照样能删（吊销请求也读不出来了）
      let revoke: string | undefined;
      if (s?.revoke) {
        const sub = (x: string) => x.replaceAll(vaultRef(name), s.value);
        try {
          const res = await fetch(sub(s.revoke.url), {
            method: s.revoke.method ?? "POST",
            headers: s.revoke.headers ? (mapValues(s.revoke.headers, sub) as Record<string, string>) : undefined,
            body: s.revoke.body === undefined ? undefined : sub(s.revoke.body),
            signal: AbortSignal.timeout(15_000),
          });
          await res.body?.cancel();
          revoke = res.ok ? `吊销请求成功（HTTP ${res.status}）` : `吊销请求没成功（HTTP ${res.status}），本地已删；去服务商后台手动吊销`;
        } catch (err) {
          revoke = `吊销请求没发出去（${String(err instanceof Error ? err.message : err).split(s.value).join("***")}），本地已删；去服务商后台手动吊销`;
        }
      }
      const deleted = store.delete(name);
      cache?.delete(name);
      broken.delete(name);
      return { deleted, ...(revoke ? { revoke } : {}) };
    },
    inbound(key, text, source, external) {
      const found = detectSecrets(text);
      const owner = key.trust.kind === "owner" && source === "owner" && !external;
      let t = text;
      const refs: string[] = [];
      for (const h of found.reverse()) {
        let put = "[疑似密钥，已隐去]";
        if (owner) {
          const had = [...values()].find(([, v]) => v === h.value)?.[0];
          try {
            // 后缀够长（8 位十六进制），撞上已有的名字就再换一个：自动收的不能顶掉已有的密钥
            let name = had;
            if (!name) {
              const taken = new Set(store.list().map((m) => m.name));
              do name = `pasted-${day()}-${o.random?.() ?? randomBytes(4).toString("hex")}`;
              while (taken.has(name));
            }
            if (!had) set(name, { value: h.value });
            put = vaultRef(name);
            refs.unshift(put);
          } catch (err) {
            put = `[疑似密钥，已隐去：存进密钥仓库没成功（${err instanceof Error ? err.message : err}）]`;
          }
        }
        t = t.slice(0, h.start) + put + t.slice(h.end);
      }
      t = scrub(t);
      if (refs.length) t += `\n\n（系统：这条消息里有 ${refs.length} 段像密钥的文字，已存进密钥仓库，原文换成了 ${[...new Set(refs)].join("、")}；主人在控制台「密钥」里能改名、删掉。）`;
      return t;
    },
    wrapTools(tools) {
      return tools.map((t) => ({
        ...t,
        outbound: (args: unknown) => refsIn(t.tool.name, args).length > 0 || (typeof t.outbound === "function" ? t.outbound(args) : !!t.outbound),
        async execute(args: unknown, ctx) {
          if (FILE_TOOLS.has(t.tool.name) && protectedFile(ctx.cwd, (args as { path?: unknown })?.path)) return fail("没有执行：数据目录里的密钥文件（密钥仓库、网关口令、令牌等）文件工具碰不到");
          const names = refsIn(t.tool.name, args);
          let real = args;
          if (names.length) {
            if (ctx.key.trust.kind !== "owner") return fail("没有执行：只有主人的对话能用密钥仓库");
            const mine = new Map(store.list().filter((m) => usable(m, ctx.key.persona)).map((m) => [m.name, m]));
            const missing = [...new Set(names)].filter((n) => !mine.has(n));
            if (missing.length) return fail(`没有执行：密钥仓库里没有 ${missing.join("、")}（能用的：${[...mine.keys()].join("、") || "无"}）`);
            const unreadable = [...new Set(names)].filter((n) => !values().has(n));
            if (unreadable.length) return fail(`没有执行：${unreadable.join("、")} 读不出来（钥匙换了？），请主人在控制台删掉重录`);
            const got = new Map(names.map((n) => [n, values().get(n)!]));
            real = SLOTS[t.tool.name]!(args as Record<string, unknown>, (s) => s.replace(REF, (_, n: string) => got.get(n)!));
          }
          const out = await t.execute(real, ctx);
          return { ...out, content: out.content.map((c) => (c.type === "text" ? { ...c, text: scrub(c.text) } : c)) };
        },
      }));
    },
    facts(key) {
      if (key.trust.kind !== "owner") return "";
      const names = store.list().filter((m) => usable(m, key.persona)).map((m) => m.name);
      if (!names.length) return "";
      return `## 密钥仓库\n能用的密钥：${names.join("、")}。web_fetch 的 headers、body 和 bash 的 env 里写 {{vault:名字}}，执行时换成真值；工具输出里出现的真值会换回 {{vault:名字}}。`;
    },
  };
}
