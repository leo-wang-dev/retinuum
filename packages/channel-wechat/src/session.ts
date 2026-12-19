/** 登录凭证存在 <data>/channels/wechat/session.json（0600）。是凭证：不打日志、不进仓库。 */
import { readJsonFile } from "@retinuum/core";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WechatSession } from "./api.ts";

const dirOf = (data: string) => join(data, "channels", "wechat");

export function loadSession(data: string): WechatSession | undefined {
  const file = join(dirOf(data), "session.json");
  const s = readJsonFile<Partial<WechatSession>>(file, () => ({}));
  return s.token && s.userId ? (s as WechatSession) : undefined;
}

/** 存新登录。换了登录，旧的 context_token、没发出去的和收消息游标都作废（YOS：跨登录的旧 token 被复用）。 */
export function saveSession(data: string, s: WechatSession) {
  const dir = dirOf(data);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "session.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(s), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  for (const f of ["state.json", "cursor.json"]) rmSync(join(dir, f), { force: true });
}
