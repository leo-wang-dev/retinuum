/**
 * 设备节点：用 node 令牌另开一条连接，报上开着的能力，执行网关转来的调用。
 * 能力怎么做由 App 给（handlers）；第一次用时的系统权限由 handler 自己要。主人在设置里关掉的能力不报、不执行。
 * 结果帧不超过 1MB（网关的上限，超了连接会被断开）：超了就回错误。
 */
export interface NodeCapability {
  name: string;
  description: string;
  params?: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<unknown>;
}

export const RESULT_MAX = 1_000_000;

type WsCtor = new (url: string) => WebSocket;

export interface NodeConn {
  /** 主人改了开关：重新报一次能力。 */
  advertise(): void;
  close(): void;
}

export function startNode(url: string, token: string, caps: NodeCapability[], enabled: (name: string) => boolean, o: { onState?: (s: { online: boolean; error?: string }) => void; Ws?: WsCtor } = {}): NodeConn {
  const Ws = o.Ws ?? WebSocket;
  let ws: WebSocket;
  let closed = false;
  const on = () => caps.filter((c) => enabled(c.name));
  const advertise = () => ws?.readyState === 1 && ws.send(JSON.stringify({ type: "node/advertise", capabilities: on().map(({ name, description, params }) => ({ name, description, ...(params ? { params } : {}) })) }));
  const answer = (id: string, r: { ok: true; value: unknown } | { ok: false; error: string }) => {
    let frame = JSON.stringify({ type: "node/result", id, ...r });
    if (frame.length > RESULT_MAX) frame = JSON.stringify({ type: "node/result", id, ok: false, error: `结果太大（${frame.length} 字节，上限 ${RESULT_MAX}）` });
    if (ws.readyState === 1) ws.send(frame);
  };
  const open = () => {
    ws = new Ws(url);
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token }));
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { type: string; id?: string; capability?: string; args?: unknown };
      if (msg.type === "ready") {
        o.onState?.({ online: true });
        return advertise();
      }
      if (msg.type !== "node/invoke" || typeof msg.id !== "string") return;
      const id = msg.id;
      const cap = on().find((c) => c.name === msg.capability);
      if (!cap) return answer(id, { ok: false, error: `${String(msg.capability)} 在手机上关着` });
      const args = msg.args && typeof msg.args === "object" && !Array.isArray(msg.args) ? (msg.args as Record<string, unknown>) : {};
      cap.run(args).then(
        (value) => answer(id, { ok: true, value: value ?? null }),
        (err: unknown) => answer(id, { ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    };
    ws.onclose = (e) => {
      if (e.code === 4003) return o.onState?.({ online: false, error: "设备令牌不对或已被吊销" });
      o.onState?.({ online: false });
      if (!closed) setTimeout(() => !closed && open(), 3000);
    };
  };
  open();
  return {
    advertise: () => void advertise(),
    close: () => ((closed = true), ws.close()),
  };
}
