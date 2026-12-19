/**
 * 本机存的东西：网关地址、这台手机的 owner 令牌、设备节点的开关。都放 SecureStore（iOS 钥匙串）。
 * 设备节点的令牌不存：每次开节点时用 owner 连接现要一把（node-token，换掉旧的）。
 */
import * as SecureStore from "expo-secure-store";

export interface Saved {
  base: string;
  token: string;
  name: string;
}
export interface NodeSettings {
  enabled: boolean;
  /** 每个能力的开关（缺省关）：打开就是主人同意分身用它。 */
  caps: Record<string, boolean>;
}

const get = (k: string) => SecureStore.getItemAsync(k);
const put = (k: string, v: string) => SecureStore.setItemAsync(k, v);

export async function loadSaved(): Promise<Saved | undefined> {
  const [base, token, name] = await Promise.all([get("rt.base"), get("rt.token"), get("rt.name")]);
  return base && token && name ? { base, token, name } : undefined;
}
export async function save(s: Saved): Promise<void> {
  await Promise.all([put("rt.base", s.base), put("rt.token", s.token), put("rt.name", s.name)]);
}
export async function forget(): Promise<void> {
  await Promise.all(["rt.base", "rt.token", "rt.name", "rt.node"].map((k) => SecureStore.deleteItemAsync(k)));
}
export async function loadNodeSettings(): Promise<NodeSettings> {
  try {
    return { enabled: false, caps: {}, ...JSON.parse((await get("rt.node")) ?? "{}") };
  } catch {
    return { enabled: false, caps: {} };
  }
}
export const saveNodeSettings = (s: NodeSettings) => put("rt.node", JSON.stringify(s));
