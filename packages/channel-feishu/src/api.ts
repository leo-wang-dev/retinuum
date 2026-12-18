/**
 * 飞书开放平台的几个接口（REST，直接 fetch；SDK 只用来收长连接事件）。
 * 做法跟 YOS 飞书连接器一样，补了它没做的：令牌提前失效时刷新一次再试。
 */
import type { FeishuMessage } from "./parse.ts";

/** 发出去的一条：先发卡片（能渲染 markdown），卡片被拒就退回纯文字。 */
export interface Outgoing {
  card: object;
  text: string;
}

export interface FeishuApi {
  botInfo(): Promise<{ openId: string; name: string }>;
  /** 回复某条消息；回复不了（消息太旧、被撤回）就在那个会话里新发一条。返回新消息的 id。 */
  reply(to: { messageId?: string; chatId: string }, m: Outgoing): Promise<string | undefined>;
  /** 私聊发给某人。 */
  sendToUser(openId: string, m: Outgoing): Promise<string | undefined>;
  /** 改一张已发出的卡片（卡片要带 update_multi）。 */
  updateCard(messageId: string, card: object): Promise<void>;
  /** 按 raw_card_content 取一条消息（新格式卡片、被引用的消息）。 */
  getMessage(messageId: string): Promise<FeishuMessage | undefined>;
  userName(openId: string): Promise<string | undefined>;
}

const TOKEN_INVALID = new Set([99991663, 99991661, 99991668]);

export function createFeishuApi(o: { appId: string; appSecret: string; domain?: string; fetch?: typeof fetch }): FeishuApi {
  const base = (o.domain ?? "https://open.feishu.cn") + "/open-apis";
  const f = o.fetch ?? fetch;
  let token: { value: string; until: number } | undefined;
  const names = new Map<string, string>();

  async function tenantToken(fresh = false): Promise<string> {
    if (!fresh && token && Date.now() < token.until) return token.value;
    const r = await f(`${base}/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: o.appId, app_secret: o.appSecret }),
    });
    const j = (await r.json()) as { code: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (j.code !== 0 || !j.tenant_access_token) throw new Error(`飞书令牌拿不到：${j.code} ${j.msg ?? ""}`);
    token = { value: j.tenant_access_token, until: Date.now() + ((j.expire ?? 7200) - 60) * 1000 };
    return token.value;
  }

  async function call(method: string, path: string, body?: unknown, retried = false): Promise<any> {
    const r = await f(base + path, {
      method,
      headers: { authorization: `Bearer ${await tenantToken(retried)}`, "content-type": "application/json; charset=utf-8" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({ code: -1, msg: `HTTP ${r.status}` }))) as { code: number; msg?: string; data?: any; bot?: any };
    if (TOKEN_INVALID.has(j.code) && !retried) return call(method, path, body, true);
    if (j.code !== 0) throw new Error(`飞书 ${method} ${path.split("?")[0]} 出错：${j.code} ${j.msg ?? ""}`);
    return j;
  }

  const asCard = (card: object) => ({ msg_type: "interactive", content: JSON.stringify(card) });
  const asText = (text: string) => ({ msg_type: "text", content: JSON.stringify({ text }) });
  // 卡片被拒（比如模型写了不存在的 <at>，YOS 踩过）：退回纯文字再发一次
  async function withFallback(send: (body: object) => Promise<any>, m: Outgoing): Promise<string | undefined> {
    try {
      return (await send(asCard(m.card))).data?.message_id;
    } catch {
      return (await send(asText(m.text))).data?.message_id;
    }
  }

  return {
    async botInfo() {
      const j = await call("GET", "/bot/v3/info");
      return { openId: j.bot?.open_id, name: j.bot?.app_name };
    },
    async reply(to, m) {
      if (to.messageId) {
        try {
          const id = await withFallback((b) => call("POST", `/im/v1/messages/${encodeURIComponent(to.messageId!)}/reply`, b), m);
          if (id) return id;
        } catch {
          // 回复不了：下面在会话里新发
        }
      }
      return withFallback((b) => call("POST", "/im/v1/messages?receive_id_type=chat_id", { receive_id: to.chatId, ...b }), m);
    },
    sendToUser(openId, m) {
      return withFallback((b) => call("POST", "/im/v1/messages?receive_id_type=open_id", { receive_id: openId, ...b }), m);
    },
    async updateCard(messageId, card) {
      await call("PATCH", `/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(card) });
    },
    async getMessage(messageId) {
      const j = await call("GET", `/im/v1/messages/${encodeURIComponent(messageId)}?user_id_type=open_id&card_msg_content_type=raw_card_content`);
      const it = j.data?.items?.[0];
      if (!it) return undefined;
      return { message_id: it.message_id, chat_id: it.chat_id, chat_type: "", message_type: it.msg_type, content: it.body?.content ?? "{}", mentions: it.mentions };
    },
    async userName(openId) {
      if (names.has(openId)) return names.get(openId);
      try {
        const j = await call("GET", `/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`);
        const name = j.data?.user?.name as string | undefined;
        if (name) names.set(openId, name);
        return name;
      } catch {
        return undefined; // 没有通讯录权限：调用方用 id 代替
      }
    },
  };
}
