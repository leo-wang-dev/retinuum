// service worker：只管推送通知（不缓存页面：控制台离线也没用，网关连不上就是连不上）。
self.addEventListener("push", (e) => {
  const d = e.data ? e.data.json() : {};
  const actions = d.approval ? [{ action: "once", title: "这次可以" }, { action: "deny", title: "不行" }] : [];
  e.waitUntil(self.registration.showNotification(d.title || "Retinuum", { body: d.body || "", data: d, actions, tag: d.approval ? `approval-${d.approval.persona}/${d.approval.thread}#${d.approval.seq}` : undefined, requireInteraction: !!d.approval }));
});

self.addEventListener("notificationclick", (e) => {
  const d = e.notification.data || {};
  e.notification.close();
  if (d.approval && (e.action === "once" || e.action === "deny")) {
    e.waitUntil(
      fetch("/push/answer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...d.approval, choice: e.action }) }).then(async (r) => {
        if (!r.ok) await self.registration.showNotification("没批上", { body: ((await r.json().catch(() => ({}))).error) || String(r.status) });
      }),
    );
    return;
  }
  e.waitUntil(
    self.clients.matchAll({ type: "window" }).then((ws) => {
      for (const w of ws) if ("focus" in w) return w.navigate(d.url || "/").then((x) => x && x.focus());
      return self.clients.openWindow(d.url || "/");
    }),
  );
});
