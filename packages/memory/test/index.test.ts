import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { openJsonlEventLog, type ThreadKey } from "@retinuum/core";
import { describe, expect, it } from "vitest";
import { historySearchTool, openMemoryIndex } from "../src/index.ts";

const dm: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const group: ThreadKey = { persona: "main", thread: "family-group", trust: { kind: "group", id: "family" } };
const visitor: ThreadKey = { persona: "main", thread: "visitor-x", trust: { kind: "visitor", id: "x" } };
const other: ThreadKey = { persona: "travel", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const dir = async () => mkdtemp(join(tmpdir(), "rt-mem-"));

async function seeded() {
  const d = await dir();
  const logs = Object.fromEntries(
    await Promise.all(
      ([["dm", dm], ["group", group], ["visitor", visitor], ["other", other]] as const).map(async ([n, k]) => [n, await openJsonlEventLog(join(d, `${n}.jsonl`), k)] as const),
    ),
  );
  await logs.dm!.append({ type: "inbox/received", source: "owner", text: "我的护照号是 E12345678，别告诉别人", external: false, mode: "steer" }, { turn: 1 });
  await logs.dm!.append({ type: "llm/response", message: fauxAssistantMessage("好的，记下了护照号") }, { turn: 1 });
  await logs.group!.append({ type: "inbox/received", source: "owner", text: "周末全家去周岚家吃饭", external: false, mode: "steer" }, { turn: 1 });
  await logs.visitor!.append({ type: "inbox/received", source: "owner", text: "访客问护照办理流程", external: false, mode: "steer" }, { turn: 1 });
  await logs.other!.append({ type: "inbox/received", source: "owner", text: "出差的护照放在书房", external: false, mode: "steer" }, { turn: 1 });
  await logs.dm!.append({ type: "tool/result", callId: "w", name: "web_fetch", content: [{ type: "text", text: "网页：护照加急办理" }], isError: false, external: true }, { turn: 2 });
  await logs.dm!.append({ type: "tool/result", callId: "h", name: "history_search", content: [{ type: "text", text: "#1 护照号是 E12345678" }], isError: false }, { turn: 2 });
  const index = openMemoryIndex(join(d, "index.db"));
  for (const l of Object.values(logs)) index.sync(await l.readAll());
  return { index, logs };
}

describe("memory index", () => {
  it("owner DM sees its own and group threads of the same persona, not visitors or other personas", async () => {
    const { index } = await seeded();
    const hits = index.search({ query: "护照", viewer: dm });
    expect(hits.map((h) => h.thread).sort()).toEqual(["owner-dm", "owner-dm", "owner-dm"]); // 主人原话、助理回复、网页结果；不含历史工具的复印件
    const all = index.search({ query: "周岚", viewer: dm }); // 两个字，也要能搜到
    expect(all.map((h) => h.thread)).toEqual(["family-group"]);
  });

  it("a group thread sees only itself; a visitor sees only itself", async () => {
    const { index } = await seeded();
    expect(index.search({ query: "护照", viewer: group })).toEqual([]);
    expect(index.search({ query: "护照", viewer: visitor }).map((h) => h.thread)).toEqual(["visitor-x"]);
  });

  it("all terms must match, newest first; sync is idempotent", async () => {
    const { index, logs } = await seeded();
    index.sync(await logs.dm!.readAll());
    const both = index.search({ query: "护照 E12345678", viewer: dm });
    expect(both.map((h) => h.who)).toEqual(["owner"]); // 助理回复没有号码；history_search 的复印件不收
    const hits = index.search({ query: "护照", viewer: dm });
    expect(hits).toHaveLength(3);
    expect(hits.map((h) => h.seq)).toEqual([...hits.map((h) => h.seq)].sort((a, b) => b - a));
    expect(hits.find((h) => h.who === "web_fetch")).toMatchObject({ external: true });
  });

  it("indexes only the text of assistant replies, not tool-call arguments (searching must not make its own query a hit)", async () => {
    const d = await dir();
    const log = await openJsonlEventLog(join(d, "t.jsonl"), dm);
    await log.append({ type: "llm/response", message: fauxAssistantMessage([fauxText("我查一下"), fauxToolCall("history_search", { query: "周岚 吃饭" }, { id: "c" })], { stopReason: "toolUse" }) }, { turn: 1 });
    const index = openMemoryIndex(join(d, "i.db"));
    index.sync(await log.readAll());
    expect(index.search({ query: "周岚", viewer: dm })).toEqual([]);
    expect(index.search({ query: "我查一下", viewer: dm })).toHaveLength(1);
  });

  it("history_search over the index labels other threads and wraps external hits", async () => {
    const { index } = await seeded();
    const tool = historySearchTool(index);
    const ctx = { cwd: "/", signal: new AbortController().signal, key: dm };
    const out = await tool.execute({ query: "护照" }, ctx);
    const text = out.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(text).toMatch(/<<<EXTERNAL_CONTENT id=/);
    expect(out.external).toBe(true);
    const fam = await tool.execute({ query: "周岚" }, ctx);
    const famText = fam.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(famText).toContain("[family-group]");
    expect(famText).toMatch(/<<<EXTERNAL_CONTENT id=/); // 群里的内容进主人私聊一律按外部内容（群成员可能借助理的嘴说话）
    expect(fam.external).toBe(true);
    // 群里调用：看不到主人私聊
    const fromGroup = await tool.execute({ query: "护照" }, { ...ctx, key: group });
    expect(fromGroup.content.map((c) => (c.type === "text" ? c.text : "")).join("")).toContain("没有找到");
  });

  it("a non-owner thread sees only its own thread AND trust domain: a visitor thread named like a group doesn't see the group", async () => {
    const d = await dir();
    const g: ThreadKey = { persona: "main", thread: "x", trust: { kind: "group", id: "family" } };
    const v: ThreadKey = { persona: "main", thread: "x", trust: { kind: "visitor", id: "stranger" } };
    const lg = await openJsonlEventLog(join(d, "g.jsonl"), g);
    await lg.append({ type: "inbox/received", source: "owner", text: "群里说的家庭住址", external: false, mode: "steer" }, { turn: 1 });
    const index = openMemoryIndex(join(d, "i.db"));
    index.sync(await lg.readAll());
    expect(index.search({ query: "家庭住址", viewer: g })).toHaveLength(1);
    expect(index.search({ query: "家庭住址", viewer: v })).toEqual([]);
    expect(index.search({ query: "家庭住址", viewer: { ...g, trust: { kind: "group", id: "other" } } })).toEqual([]);
  });

  it("queries with NUL or FTS5 operators don't throw", async () => {
    const { index } = await seeded();
    for (const q of ["护照\0号", "\0", "护照 \" OR *", "NEAR(护照 号)", "护照^ -E123 :x", "周\0岚"]) expect(() => index.search({ query: q, viewer: dm })).not.toThrow();
    expect(index.search({ query: "E12345678\0", viewer: dm })).toHaveLength(1); // NUL 当空白
  });

  it("a thread whose log restarts numbering (new log file) still gets its new entries indexed", async () => {
    const d = await dir();
    const old = await openJsonlEventLog(join(d, "old.jsonl"), dm);
    await old.append({ type: "inbox/received", source: "owner", text: "旧日志里的第一句话", external: false, mode: "steer" }, { turn: 1 });
    const index = openMemoryIndex(join(d, "i.db"));
    index.sync(await old.readAll());
    await new Promise((r) => setTimeout(r, 5));
    const fresh = await openJsonlEventLog(join(d, "new.jsonl"), dm);
    await fresh.append({ type: "inbox/received", source: "owner", text: "新日志里的第一句话", external: false, mode: "steer" }, { turn: 1 });
    index.sync(await fresh.readAll());
    index.sync(await fresh.readAll()); // 重复同步仍然只收一次
    expect(index.search({ query: "第一句话", viewer: dm }).map((h) => h.text)).toEqual(["新日志里的第一句话", "旧日志里的第一句话"]);
  });

  it("an index built with the old (persona, thread, seq) key is migrated and keeps its entries", async () => {
    const d = await dir();
    const path = join(d, "i.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec(`
      create table docs (
        id integer primary key, persona text not null, thread text not null, trust_kind text not null, trust_id text not null,
        seq integer not null, ts text not null, who text not null, text text not null, external integer not null,
        unique (persona, thread, seq));
      create virtual table docs_fts using fts5(text, content='docs', content_rowid='id', tokenize='trigram');
      create trigger docs_ai after insert on docs begin insert into docs_fts(rowid, text) values (new.id, new.text); end;
      insert into docs (persona, thread, trust_kind, trust_id, seq, ts, who, text, external) values ('main', 'owner-dm', 'owner', 'leo', 1, '2026-12-01T00:00:00.000Z', 'owner', '迁移前就有的一句话', 0);
    `);
    raw.close();
    const index = openMemoryIndex(path);
    expect(index.search({ query: "迁移前就有", viewer: dm })).toHaveLength(1);
    const log = await openJsonlEventLog(join(d, "new.jsonl"), dm);
    await log.append({ type: "inbox/received", source: "owner", text: "迁移后新日志的一句话", external: false, mode: "steer" }, { turn: 1 });
    index.sync(await log.readAll());
    expect(index.search({ query: "一句话", viewer: dm })).toHaveLength(2);
    index.close();
    expect(openMemoryIndex(path).search({ query: "一句话", viewer: dm })).toHaveLength(2); // 再开一次不重复迁移
  });
});
