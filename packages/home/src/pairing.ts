/**
 * 设备配对（照 pi p4 的主人链接）：`pnpm gateway pair --name iphone` 打印一次性链接 https://<网关>/pair#<码>，
 * 10 分钟有效、只能用一次。码放在 # 后面：浏览器不会把它发给服务器、不进代理日志。
 * 页面把码 POST /pair 换成这台设备自己的 owner 令牌（clients.json 里一条，能单独吊销），之后用它连网关。
 * 码只存哈希；错码和令牌错一起限流。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "@retinuum/core";
import { openClients, type Clients } from "./clients.ts";
import type { Route } from "./gateway.ts";

interface Pending {
  name: string;
  hash: string;
  expires: number;
}
const TTL = 10 * 60_000;
const file = (data: string) => join(data, "pairings.json");
const hashOf = (code: string) => createHash("sha256").update(code).digest();

/** 名字已经给了别的角色（adapter、node）：配对会顶掉那把令牌，不行。同一台设备重新配对（owner）就是换令牌，可以。 */
const takenByOther = (records: { name: string; role: string }[], name: string) => {
  const r = records.find((x) => x.name === name);
  if (r && r.role !== "owner") throw new Error(`${name} 已经是一把 ${r.role} 令牌的名字了，设备换个名字`);
};

/** 生成一次性配对码（同名设备的旧码作废）。返回明文码：只这一次。 */
export function createPairing(data: string, name: string, now = Date.now()): string {
  if (!/^[a-z][\w.-]{0,63}$/i.test(name) || name === "owner") throw new Error(`设备名只能是字母开头的字母、数字、. _ -：${name}`);
  takenByOther(openClients(data).list(), name);
  const code = randomBytes(18).toString("base64url");
  const all = readJsonFile<Pending[]>(file(data), () => []).filter((p) => p.expires > now && p.name !== name);
  all.push({ name, hash: hashOf(code).toString("hex"), expires: now + TTL });
  writeJsonFile(file(data), all, 0o600);
  return code;
}

/** 用掉一个配对码：对的话建这台设备的 owner 令牌并返回；码作废。名字这期间被别的角色占了就抛错。 */
export function redeemPairing(data: string, clients: Clients, code: string, now = Date.now()): { name: string; token: string } | undefined {
  if (typeof code !== "string" || !code) return undefined;
  const all = readJsonFile<Pending[]>(file(data), () => []).filter((p) => p.expires > now);
  const h = hashOf(code);
  let hit: Pending | undefined;
  for (const p of all) {
    const x = Buffer.from(p.hash, "hex");
    if (x.length === h.length && timingSafeEqual(x, h)) hit ??= p;
  }
  writeJsonFile(
    file(data),
    all.filter((p) => p !== hit),
    0o600,
  );
  if (!hit) return undefined;
  takenByOther(clients.list(), hit.name);
  return { name: hit.name, token: clients.add(hit.name, "owner", undefined, { replace: true }) };
}

/** POST /pair {code} → {name, token}。 */
export function pairRoute(data: string, clients: Clients): Route {
  return async (ctx) => {
    if (ctx.url.pathname !== "/pair" || ctx.req.method !== "POST") return false;
    let code: unknown;
    try {
      code = JSON.parse((await ctx.body(4096)).toString("utf8")).code;
    } catch {
      return ctx.json(400, { error: "要 JSON {code}" }), true;
    }
    let r: ReturnType<typeof redeemPairing>;
    try {
      r = redeemPairing(data, clients, String(code ?? ""));
    } catch (err) {
      return ctx.json(409, { error: err instanceof Error ? err.message : String(err) }), true;
    }
    if (!r) {
      ctx.fail();
      return ctx.json(401, { error: "配对码不对、过期了或已经用过" }), true;
    }
    ctx.json(200, r);
    return true;
  };
}
