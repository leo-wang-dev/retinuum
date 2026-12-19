import { DatabaseSync } from "node:sqlite";
import type { HarnessEvent, ThreadKey } from "@retinuum/core";
import { fullText, isExternal } from "@retinuum/loop";

/** 一条检索命中。 */
export interface Hit {
  persona: string;
  thread: string;
  seq: number;
  ts: string;
  /** 谁说的：主人/定时等来源、"助理"、或工具名。 */
  who: string;
  text: string;
  external: boolean;
  /** 这条所在对话线的信任域。 */
  trustKind: string;
}

export interface MemoryIndex {
  /** 把一条对话线的事件收进索引（已收过的跳过）。 */
  sync(events: HarnessEvent[]): void;
  /** 全文检索：空格分开的词都要出现，最新的在前。viewer 决定能看到哪些对话线。 */
  search(q: { query: string; viewer: ThreadKey; limit?: number }): Hit[];
  /** 某个分身下出现过的群对话线。 */
  groups(persona: string): string[];
  close(): void;
}

/** 收进索引的事件：主人和外部的消息、助理的回复、工具结果（历史和记忆工具自己的输出是复印件，不收）。 */
function doc(e: HarnessEvent): { who: string; text: string } | undefined {
  if (e.type === "inbox/received") return { who: e.source, text: fullText(e) };
  if (e.type === "llm/response") {
    // 只收回复的文字：工具调用的参数（比如 history_search 的查询词）收进来，搜一次就成了下次的命中
    const text = e.message.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
    return text ? { who: "助理", text } : undefined;
  }
  if (e.type === "tool/result" && !e.name.startsWith("history_") && !e.name.startsWith("memory_")) return { who: e.name, text: fullText(e) };
  return undefined;
}

/**
 * 原始消息的全文检索（设计文档 5.8 存储第 1 层）：从事件日志建，永不改写。
 * SQLite FTS5 trigram 分词支持中文，但词至少 3 个字；更短的词（"周岚"）用 LIKE 兜底。
 */
export function openMemoryIndex(path: string): MemoryIndex {
  const db = new DatabaseSync(path);
  // 同一条事件认 (分身, 线, 编号, 时间)：一条线换了新日志文件，编号从 1 重来，时间不会和旧日志的撞
  const table = `create table if not exists docs (
      id integer primary key, persona text not null, thread text not null, trust_kind text not null, trust_id text not null,
      seq integer not null, ts text not null, who text not null, text text not null, external integer not null,
      unique (persona, thread, seq, ts))`;
  const old = db.prepare("select sql from sqlite_master where name = 'docs'").get() as { sql: string } | undefined;
  if (old && /unique \(persona, thread, seq\)/.test(old.sql)) {
    // 旧索引（只认编号）：原样搬到新表，行号不变，全文索引照旧对得上
    db.exec(`begin; drop trigger if exists docs_ai; alter table docs rename to docs_v1; ${table}; insert into docs select * from docs_v1; drop table docs_v1; commit;`);
  }
  db.exec(`
    ${table};
    create virtual table if not exists docs_fts using fts5(text, content='docs', content_rowid='id', tokenize='trigram');
    create trigger if not exists docs_ai after insert on docs begin insert into docs_fts(rowid, text) values (new.id, new.text); end;
  `);
  const insert = db.prepare(
    "insert or ignore into docs (persona, thread, trust_kind, trust_id, seq, ts, who, text, external) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );

  return {
    sync(events) {
      db.exec("begin");
      try {
        for (const e of events) {
          const d = doc(e);
          if (d && d.text) insert.run(e.persona, e.thread, e.trust.kind, e.trust.id, e.seq, e.ts, d.who, d.text, isExternal(e) ? 1 : 0);
        }
        db.exec("commit");
      } catch (err) {
        db.exec("rollback");
        throw err;
      }
    },
    search({ query, viewer, limit = 20 }) {
      // 控制字符（NUL 会让全文检索报错）当空白；FTS5 的运算符在下面整词加引号后只是普通字符
      const terms = query.replace(/[\u0000-\u001f\u007f]/g, " ").split(/\s+/).filter(Boolean);
      if (terms.length === 0) return [];
      const where: string[] = ["d.persona = ?"];
      const args: (string | number)[] = [viewer.persona];
      // 信任域（设计文档 5.1）：主人私聊能搜同一分身的主人线和群；群、访客、分身间对话只能搜自己这条线（线名和信任域都要对上，线名撞了也不串）
      if (viewer.trust.kind === "owner") where.push("d.trust_kind in ('owner', 'group')");
      else {
        where.push("d.thread = ? and d.trust_kind = ? and d.trust_id = ?");
        args.push(viewer.thread, viewer.trust.kind, viewer.trust.id);
      }
      const long = terms.filter((t) => [...t].length >= 3);
      for (const t of terms.filter((t) => [...t].length < 3)) {
        where.push("d.text like ? escape '\\'");
        args.push(`%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      }
      let sql: string;
      if (long.length > 0) {
        sql = `select d.* from docs_fts f join docs d on d.id = f.rowid where docs_fts match ? and ${where.join(" and ")}`;
        args.unshift(long.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND "));
      } else sql = `select d.* from docs d where ${where.join(" and ")}`;
      const rows = db.prepare(`${sql} order by d.ts desc, d.seq desc limit ?`).all(...args, limit) as Record<string, string | number>[];
      return rows.map((r) => ({
        persona: String(r.persona),
        thread: String(r.thread),
        seq: Number(r.seq),
        ts: String(r.ts),
        who: String(r.who),
        text: String(r.text),
        external: r.external === 1,
        trustKind: String(r.trust_kind),
      }));
    },
    groups: (persona) =>
      (db.prepare("select distinct thread from docs where persona = ? and trust_kind = 'group' order by thread").all(persona) as { thread: string }[]).map((r) => r.thread),
    close: () => db.close(),
  };
}
