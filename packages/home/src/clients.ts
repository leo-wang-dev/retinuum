/**
 * 网关的客户端令牌表（data/clients.json）：谁能连网关、以什么身份。
 * - owner：主人这边的程序（终端、主人的渠道连接器、控制台、手机 App），能做一切。
 *   data/gateway.token（或 RETINUUM_GATEWAY_TOKEN）就是一把 owner 令牌，名字叫 owner。
 * - adapter：别的协议接进来（MCP、ACP 桥等）。只能往自己前缀下的线投消息，trust 由网关按范围定，
 *   不能答审批、不能建分身，只收得到自己那几条线的事件。
 * - node：设备节点（手机），提供工具，不发消息（第 12 块）。
 * 令牌只存 SHA-256，比较用常量时间；明文只在建的时候给一次。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "@retinuum/core";

export type ClientRole = "owner" | "adapter" | "node";
/** adapter 的范围：能投的线都以 threadPrefix 开头；trust 是主人域还是访客域；asOwner 时算主人原话（不沾染）。 */
export interface ClientScope {
  threadPrefix: string;
  trust: "owner" | "visitor";
  asOwner?: boolean;
}
export interface ClientRecord {
  name: string;
  hash: string;
  role: ClientRole;
  scope?: ClientScope;
  created: string;
}

const NAME = /^[a-z][\w.-]{0,63}$/i;
/**
 * 别人在用的线前缀，adapter 的前缀不能和它们重叠：主人令牌走 OpenAI / A2A 接口时的线（openai-…、a2a-…）、
 * 主人私聊 owner-dm、各渠道的访客线和群线（<渠道>-dm-…、<渠道>-g-…）。
 */
export const RESERVED_PREFIXES = ["owner-", "openai-", "a2a-", "feishu-", "wecom-", "wechat-", "dingtalk-", "email-", "e2s-", "hxa-", "worktool-"];
/** 两个前缀重叠（一个是另一个的开头）：较短的那个就能碰较长那个的线。 */
export const overlaps = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const same = (a: string, b: string) => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
};

/** 这把令牌已经吊销（或换了新的）：all 里没有同名同哈希的了。owner（gateway.token）不在表里，不算。 */
export const revoked = (all: ClientRecord[], c: ClientRecord) => c.name !== "owner" && !all.some((r) => r.name === c.name && r.hash === c.hash);

export interface Clients {
  /** 建一把令牌，返回明文令牌：只这一次。名字已经有了就报错，除非 replace（换掉它原来的令牌，角色以这次的为准）。 */
  add(name: string, role: ClientRole, scope?: ClientScope, o?: { replace?: boolean }): string;
  /** 吊销；返回有没有这个名字。吊销设备的 owner 令牌时连带它的 <名字>-node。正连着的由网关断开（它盯着这个文件）。 */
  revoke(name: string): boolean;
  list(): ClientRecord[];
  /** 令牌对应的客户端；不认识返回 undefined。 */
  check(token: string): ClientRecord | undefined;
  /** 文件被别的进程（命令行）改过就重新读；返回是否变了。 */
  reload(): boolean;
}

export function openClients(data: string, ownerToken?: string): Clients {
  const file = join(data, "clients.json");
  let records: ClientRecord[] = [];
  let mtime = -1;
  const load = () => {
    const m = existsSync(file) ? statSync(file).mtimeMs : 0;
    if (m === mtime) return false;
    mtime = m;
    records = readJsonFile<ClientRecord[]>(file, () => []).filter((r) => r && typeof r.hash === "string" && NAME.test(r.name));
    return true;
  };
  const save = () => {
    writeJsonFile(file, records, 0o600);
    mtime = statSync(file).mtimeMs;
  };
  load();
  const owner: ClientRecord | undefined = ownerToken ? { name: "owner", hash: hashOf(ownerToken), role: "owner", created: "" } : undefined;
  return {
    add(name, role, scope, o) {
      if (!NAME.test(name) || name === "owner") throw new Error(`名字只能是字母开头的字母、数字、. _ -（owner 留给 gateway.token）：${name}`);
      if (role === "adapter" && !scope) throw new Error("adapter 要给范围（threadPrefix、trust）");
      if (scope && !/^[a-z][\w.-]{0,40}-$/i.test(scope.threadPrefix)) throw new Error(`线的前缀要以字母开头、以 - 结尾：${scope.threadPrefix}`);
      load();
      // 同名会顶掉原来那把（不管什么角色）：要换得明说
      const had = records.find((r) => r.name === name);
      if (had && !o?.replace) throw new Error(`已经有 ${name}（${had.role}）了：要换先 revoke，或者换个名字`);
      const clash = scope && [...RESERVED_PREFIXES, ...records.flatMap((r) => (r.name !== name && r.scope ? [r.scope.threadPrefix] : []))].find((p) => overlaps(p, scope.threadPrefix));
      if (clash) throw new Error(`线的前缀 ${scope!.threadPrefix} 和已经在用的 ${clash} 重叠（一个是另一个的开头）：换一个`);
      const token = randomBytes(24).toString("base64url");
      records = records.filter((r) => r.name !== name);
      records.push({ name, hash: hashOf(token), role, ...(scope ? { scope } : {}), created: new Date().toISOString() });
      save();
      return token;
    },
    revoke(name) {
      load();
      const before = records.length;
      const gone = records.find((r) => r.name === name);
      // 设备的 owner 令牌没了，它现要的 node 令牌也不该还在
      records = records.filter((r) => r.name !== name && !(gone?.role === "owner" && r.role === "node" && r.name === `${name}-node`));
      if (records.length === before) return false;
      save();
      return true;
    },
    list: () => (load(), [...records]),
    check(token) {
      if (typeof token !== "string" || !token) return undefined;
      load();
      const h = hashOf(token);
      // 全部比一遍再返回：用时不随命中位置变
      let hit: ClientRecord | undefined;
      for (const r of owner ? [owner, ...records] : records) if (same(r.hash, h)) hit ??= r;
      return hit;
    },
    reload: load,
  };
}
