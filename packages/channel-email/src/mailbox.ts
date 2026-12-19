/**
 * 收件箱：连接器只要这几个动作；imapMailbox 把 imapflow（MIT）包成这样，断了下次用时重连。
 */

export interface Mailbox {
  /** 打开收件箱：UIDVALIDITY 变了说明邮箱重建过，旧 UID 全部作废。 */
  open(): Promise<{ uidValidity: string; uidNext: number }>;
  /** UID 大于 after 的信，从小到大。 */
  newUids(after: number): Promise<number[]>;
  source(uid: number): Promise<Buffer | undefined>;
  markSeen(uid: number): Promise<void>;
  close(): Promise<void>;
}

/** imapflow 的 ImapFlow 里用到的部分。 */
export interface ImapLike {
  usable: boolean;
  connect(): Promise<void>;
  logout(): Promise<void>;
  on(event: "error", fn: (err: Error) => void): unknown;
  mailboxOpen(path: string): Promise<{ uidValidity: bigint | number | string; uidNext: number }>;
  search(query: { uid: string }, options: { uid: true }): Promise<number[] | false | undefined>;
  fetchOne(seq: string, query: { source: true }, options: { uid: true }): Promise<{ source?: Buffer } | false>;
  messageFlagsAdd(range: string, flags: string[], options: { uid: true }): Promise<boolean>;
}

export function imapMailbox(make: () => ImapLike, log: (s: string) => void = () => {}): Mailbox {
  let client: ImapLike | undefined;
  const use = async <T>(job: (c: ImapLike) => Promise<T>): Promise<T> => {
    if (!client?.usable) {
      const c = make();
      c.on("error", (err) => log(`IMAP 出错：${err.message}`));
      await c.connect();
      client = c;
    }
    const c = client;
    try {
      return await job(c);
    } catch (err) {
      // 连接坏了下次重建
      client = undefined;
      void c.logout().catch(() => {});
      throw err;
    }
  };
  return {
    open: () => use(async (c) => {
      const box = await c.mailboxOpen("INBOX");
      return { uidValidity: String(box.uidValidity), uidNext: box.uidNext };
    }),
    // 「N:*」在 N 大于最大 UID 时会返回最后一封（* 指最大的那个，区间两头可以倒过来），所以还要再筛一遍
    newUids: (after) => use(async (c) => ((await c.search({ uid: `${after + 1}:*` }, { uid: true })) || []).filter((u) => u > after).sort((a, b) => a - b)),
    // 一封一封取：imapflow 的 fetch 迭代没走完时发别的命令会卡死
    source: (uid) => use(async (c) => {
      const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
      return m ? m.source : undefined;
    }),
    markSeen: (uid) => use(async (c) => void (await c.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true }))),
    async close() {
      await client?.logout().catch(() => {});
      client = undefined;
    },
  };
}
