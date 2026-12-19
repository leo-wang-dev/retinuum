import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// service worker 在假的 self 里跑：只看它显示的通知
it("approval notifications from different threads with the same seq don't replace each other (tag has persona/thread)", async () => {
  const handlers: Record<string, (e: unknown) => void> = {};
  const shown: { title: string; tag?: string }[] = [];
  const self = { addEventListener: (t: string, f: (e: unknown) => void) => (handlers[t] = f), registration: { showNotification: async (title: string, o: { tag?: string }) => void shown.push({ title, tag: o.tag }) } };
  new Function("self", readFileSync(join(import.meta.dirname, "..", "public", "sw.js"), "utf8"))(self);
  const push = (approval: object) => handlers.push!({ data: { json: () => ({ title: "等你批", approval }) }, waitUntil: () => {} });
  push({ persona: "main", thread: "owner-dm", seq: 7, sig: "a" });
  push({ persona: "travel", thread: "owner-dm", seq: 7, sig: "b" });
  push({ persona: "main", thread: "feishu-g-1", seq: 7, sig: "c" });
  expect(new Set(shown.map((s) => s.tag)).size).toBe(3);
});
