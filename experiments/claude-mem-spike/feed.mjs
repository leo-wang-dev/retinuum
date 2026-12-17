// 试验：把评测里的"深圳出差"对话按 iMessage 接入的做法喂给 claude-mem（personal-assistant 模式），看它记下什么。
// 用法：node feed.mjs <port> <fixture.json>
import { readFileSync } from "node:fs";

const [port, fixture] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const fx = JSON.parse(readFileSync(fixture, "utf8"));
const post = async (path, body) => {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return `${r.status} ${(await r.text()).slice(0, 120)}`;
};

// 按主人的每条消息切成一段对话
const windows = [];
for (const t of fx.turns) {
  if (t.owner) windows.push([`主人：${t.owner}`]);
  else if (t.tool) windows.at(-1).push(`助理调用 ${t.tool.name}(${JSON.stringify(t.tool.args)}) → ${t.tool.result}`);
  else if (t.assistant) windows.at(-1).push(`助理：${t.assistant}`);
}
const session = { contentSessionId: `spike-${Date.now()}`, platformSource: "retinuum", project: "main" };
console.log("init", await post("/api/sessions/init", { ...session, prompt: "这是主人和私人助理的一段对话（今天是 2026-12-16，周三），不是写代码的会话。记下主人的偏好、人、计划、承诺和精确标识。", customTitle: "深圳出差" }));
for (const w of windows) console.log("obs", await post("/api/sessions/observations", { ...session, tool_name: "PersonalAssistantChat", tool_input: { window: "conversation" }, tool_response: w.join("\n") }));
const lastAssistant = fx.turns.filter((t) => t.assistant).at(-1).assistant;
console.log("summarize", await post("/api/sessions/summarize", { ...session, last_assistant_message: lastAssistant }));
console.log("end", await post("/api/sessions/session-end", { ...session, reason: "spike" }));
