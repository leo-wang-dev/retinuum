/**
 * 手机提供给分身的能力（设备节点）。设置里每个能力单独开关（App 内的同意）；
 * 要系统权限的（定位、通知）第一次被调时由系统弹窗问主人，不给就回错误。
 */
import * as Clipboard from "expo-clipboard";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import type { NodeCapability } from "../lib/node";

export const capabilities: NodeCapability[] = [
  {
    name: "location.get",
    description: "手机现在的位置：纬度、经度、精度（米）、时间。",
    params: { type: "object", properties: {} },
    async run() {
      const p = await Location.requestForegroundPermissionsAsync();
      if (!p.granted) throw new Error("主人没给定位权限");
      const l = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      return { latitude: l.coords.latitude, longitude: l.coords.longitude, accuracy: l.coords.accuracy, at: new Date(l.timestamp).toISOString() };
    },
  },
  {
    name: "notify.local",
    description: "在手机上立刻弹一条本地通知（不经推送服务）。",
    params: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["body"] },
    async run(a) {
      const p = await Notifications.requestPermissionsAsync();
      if (!p.granted) throw new Error("主人没给通知权限");
      await Notifications.scheduleNotificationAsync({ content: { title: String(a.title ?? "Retinuum").slice(0, 100), body: String(a.body ?? "").slice(0, 1000) }, trigger: null });
      return { shown: true };
    },
  },
  {
    name: "clipboard.set",
    description: "把一段文字放进手机剪贴板（覆盖原来的内容）。",
    params: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async run(a) {
      if (typeof a.text !== "string") throw new Error("要 text");
      await Clipboard.setStringAsync(a.text.slice(0, 100_000));
      return { copied: a.text.length };
    },
  },
];
