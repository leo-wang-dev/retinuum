/**
 * 设备节点（第 12 块）：主人的手机等设备用 node 令牌连上网关，报上自己能做的事（能力），分身用 device 工具调。
 * - 设备连上后发 {type:"node/advertise", capabilities:[{name, description, params}]}；同一设备再报一次就整个换掉。
 * - 调用：网关发 {type:"node/invoke", id, capability, args}，设备回 {type:"node/result", id, ok, value|error}；
 *   最多等 60 秒；设备断开时，在等的调用立刻失败。
 * - 每个能力第一次用时由设备自己向主人要系统权限 / App 内的同意（App 的事，网关不管）。
 * 框架只管：只给主人域的线、调用算对外动作（沾了外部内容要主人批）、结果算外部内容、结果大小有上限；
 * 能力表有上限（32 个、说明 300 字、参数 4KB），list 给模型看时包成外部内容（设备自报的）。
 */
import { randomUUID } from "node:crypto";
import { map, obj, oneOf, opt, str, unknown, type Static } from "@earendil-works/pi-schema";
import { wrapExternal, type ToolDefinition, type ToolOutput } from "@retinuum/loop";

export interface Capability {
  name: string;
  description: string;
  /** 参数的 JSON Schema（设备给的，原样给模型看）。 */
  params?: Record<string, unknown>;
}

export type NodeResult = { type: "node/result"; id: string; ok: true; value?: unknown } | { type: "node/result"; id: string; ok: false; error: string };

/** 一个连着的设备：网关的连接收到 node/result 时交给 result；断开时调 detach。 */
export interface NodeLink {
  result(m: NodeResult): void;
  detach(): void;
}

export interface Devices {
  /** 设备报上能力（替换它之前报的）；send 把调用发给这台设备。 */
  attach(device: string, capabilities: Capability[], send: (m: { type: "node/invoke"; id: string; capability: string; args: unknown }) => void): NodeLink;
  list(): { device: string; capabilities: Capability[] }[];
  invoke(device: string, capability: string, args: unknown, ms?: number): Promise<unknown>;
}

const CAP_NAME = /^[a-z][\w.-]{0,63}$/i;
/** 一台设备最多报这么多能力；说明最长这么多字；参数的 JSON Schema 最大这么多字节。都会进模型的上下文：不能让一台设备撑爆它。 */
const MAX_CAPS = 32;
const MAX_DESC = 300;
const MAX_PARAMS = 4096;

/** 校验设备报的能力：不合格的整个拒绝（设备是主人的，报错了说清楚比悄悄丢掉好）。 */
export function parseCapabilities(x: unknown): Capability[] {
  if (!Array.isArray(x) || x.length > MAX_CAPS) throw new Error(`capabilities 要是数组，最多 ${MAX_CAPS} 个`);
  return x.map((c: Partial<Capability>) => {
    if (!c || typeof c.name !== "string" || !CAP_NAME.test(c.name)) throw new Error(`能力名不对：${String(c?.name)}`);
    if (typeof c.description !== "string" || c.description.length > MAX_DESC) throw new Error(`${c.name} 要有 description（最多 ${MAX_DESC} 字）`);
    if (c.params !== undefined && (typeof c.params !== "object" || c.params === null || Array.isArray(c.params))) throw new Error(`${c.name} 的 params 要是 JSON Schema 对象`);
    if (c.params !== undefined && Buffer.byteLength(JSON.stringify(c.params)) > MAX_PARAMS) throw new Error(`${c.name} 的 params 太大（最多 4KB）`);
    return { name: c.name, description: c.description, ...(c.params ? { params: c.params } : {}) };
  });
}

export function createDevices(): Devices {
  const nodes = new Map<string, { capabilities: Capability[]; send: Parameters<Devices["attach"]>[2]; waiting: Map<string, { ok(v: unknown): void; fail(e: Error): void }> }>();
  return {
    attach(device, capabilities, send) {
      // 同一台设备重连：旧连接上在等的调用作废（结果会回到旧连接，等不到了）
      const old = nodes.get(device);
      for (const w of old?.waiting.values() ?? []) w.fail(new Error(`设备 ${device} 重新连上了，这次调用没有结果`));
      const me = { capabilities, send, waiting: new Map() };
      nodes.set(device, me);
      return {
        result(m) {
          const w = me.waiting.get(m.id);
          me.waiting.delete(m.id);
          if (m.ok) w?.ok(m.value);
          else w?.fail(new Error(String(m.error ?? "设备没说原因")));
        },
        detach() {
          for (const w of me.waiting.values()) w.fail(new Error(`设备 ${device} 断开了`));
          me.waiting.clear();
          if (nodes.get(device) === me) nodes.delete(device);
        },
      };
    },
    list: () => [...nodes].map(([device, n]) => ({ device, capabilities: n.capabilities })),
    invoke(device, capability, args, ms = 60_000) {
      const n = nodes.get(device);
      if (!n) return Promise.reject(new Error(`设备 ${device} 不在线`));
      if (!n.capabilities.some((c) => c.name === capability)) return Promise.reject(new Error(`设备 ${device} 没有 ${capability}`));
      const id = randomUUID();
      return new Promise((ok, fail) => {
        const timer = setTimeout(() => {
          n.waiting.delete(id);
          fail(new Error(`设备 ${device} ${Math.round(ms / 1000)} 秒没回`));
        }, ms);
        n.waiting.set(id, { ok: (v) => (clearTimeout(timer), ok(v)), fail: (e) => (clearTimeout(timer), fail(e)) });
        try {
          n.send({ type: "node/invoke", id, capability, args: args ?? {} });
        } catch (err) {
          n.waiting.get(id)?.fail(err instanceof Error ? err : new Error(String(err)));
          n.waiting.delete(id);
        }
      });
    },
  };
}

const params = obj({
  action: oneOf(["list", "invoke"] as const, { description: "list：在线的设备和各自的能力；invoke：调一台设备的一个能力" }),
  device: opt(str({ description: "invoke：设备名（从 list 看）" })),
  capability: opt(str({ description: "invoke：能力名（从 list 看）" })),
  args: opt(map(unknown(), { description: "invoke：参数，按 list 里这个能力的 params" })),
});

/** 给模型的文字结果最长这么多字（图片另算，单条结果的帧本身有 1MB 上限）。 */
const TEXT_MAX = 50_000;
const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true });

/** 设备回来的结果：{image, mimeType} 当图片给模型，其余转成 JSON 文字。都按外部内容包好。 */
function output(device: string, value: unknown): ToolOutput {
  const v = value as { image?: unknown; mimeType?: unknown; [k: string]: unknown } | undefined;
  if (v && typeof v.image === "string" && typeof v.mimeType === "string" && /^image\/(jpeg|png)$/.test(v.mimeType)) {
    const { image, mimeType, ...rest } = v;
    return { external: true, content: [{ type: "image", data: image as string, mimeType: mimeType as string }, { type: "text", text: wrapExternal(JSON.stringify(rest), `设备 ${device}`) }] };
  }
  let text = value === undefined ? "（没有返回内容）" : JSON.stringify(value);
  if (text.length > TEXT_MAX) text = `${text.slice(0, TEXT_MAX)}…（截断，原长 ${text.length} 字）`;
  return { external: true, content: [{ type: "text", text: wrapExternal(text, `设备 ${device}`) }] };
}

/** 分身调主人的设备。只放进主人域的线（startHome 里按线的 trust 决定给不给）。 */
export function deviceTool(devices: Devices): ToolDefinition<Static<typeof params>> {
  return {
    tool: {
      name: "device",
      description: "主人连着网关的设备（手机等）和它们提供的能力（定位、本地通知、剪贴板等，以 list 为准）。设备第一次用某个能力时会在设备上请主人允许。设备不在线时调不到。",
      parameters: params,
    },
    idempotent: false,
    outbound: true, // 会在主人的设备上做事（弹通知、改剪贴板）
    timeoutMs: 70_000,
    async execute(a, ctx) {
      if (ctx.key.trust.kind !== "owner") return fail("这条对话不能用主人的设备");
      if (a.action === "list") {
        const all = devices.list();
        if (!all.length) return ok("没有在线的设备。");
        // 能力的名字、说明、参数是设备自报的（拿到 node 令牌就能报）：和调用结果一样包成外部内容，只是不让本轮沾染
        return ok(wrapExternal(all.map((d) => [`${d.device}`, ...d.capabilities.map((c) => `  ${c.name}：${c.description}${c.params ? `\n    params: ${JSON.stringify(c.params)}` : ""}`)].join("\n")).join("\n"), "设备自报的能力表"));
      }
      if (!a.device || !a.capability) return fail("invoke 要给 device 和 capability");
      try {
        return output(a.device, await devices.invoke(a.device, a.capability, a.args ?? {}));
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
