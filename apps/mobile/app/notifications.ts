/**
 * 通知：网关经 APNs 直接发（不经 Expo 推送服务），所以要的是原生的 APNs 设备 token（getDevicePushTokenAsync），
 * 注册到网关 POST /push/apns。审批通知的 category 是 APPROVAL：「这次可以」（要解锁）/「不行」两个按钮，
 * 点了在后台 POST /push/answer（凭通知里对这一条审批的签名，不用令牌）。
 * 注意：Expo Go 里拿不到 APNs token，要开发版（npx expo run:ios 或 EAS development build）。
 */
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false }),
});

export async function setupCategories(): Promise<void> {
  await Notifications.setNotificationCategoryAsync("APPROVAL", [
    { identifier: "once", buttonTitle: "这次可以", options: { opensAppToForeground: false, isAuthenticationRequired: true } },
    { identifier: "deny", buttonTitle: "不行", options: { opensAppToForeground: false, isDestructive: true } },
  ]);
}

interface Signed {
  persona: string;
  thread: string;
  seq: number;
  sig: string;
}

/** 在模块加载时就挂上（index.ts）：App 在后台被按钮叫醒时要马上接得到。App 被杀掉时 iOS 不一定叫得醒 JS，这时点开通知进审批页批。 */
export function listenAnswers(): void {
  Notifications.addNotificationResponseReceivedListener(async (r) => {
    const choice = r.actionIdentifier;
    if (choice !== "once" && choice !== "deny") return;
    const a = (r.notification.request.content.data as { approval?: Signed } | null)?.approval;
    const base = await SecureStore.getItemAsync("rt.base");
    if (!a || !base) return;
    try {
      const res = await fetch(`${base}/push/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...a, choice }) });
      if (res.ok) await Notifications.dismissNotificationAsync(r.notification.request.identifier);
    } catch {
      // 网络不通：通知还在，进 App 的审批页再批
    }
  });
}

/** 要通知权限、拿 APNs token、交给网关。返回 token 的前几位（给设置页显示）。 */
export async function registerApns(base: string, token: string): Promise<string> {
  const p = await Notifications.requestPermissionsAsync();
  if (!p.granted) throw new Error("没有通知权限（系统设置里打开）");
  const t = await Notifications.getDevicePushTokenAsync();
  if (t.type !== "ios" || typeof t.data !== "string") throw new Error("只支持 iOS 的 APNs");
  const res = await fetch(`${base}/push/apns`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ token: t.data }) });
  if (!res.ok) throw new Error(`网关没收下（${res.status}）：网关配了 RETINUUM_APNS_* 吗？`);
  return t.data.slice(0, 8);
}
