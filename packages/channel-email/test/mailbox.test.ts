import { describe, expect, it } from "vitest";
import { imapMailbox, type ImapLike } from "../src/index.ts";

function fakeImap(uids: number[], log: string[]) {
  let made = 0;
  const make = (): ImapLike => {
    const id = ++made;
    const c: ImapLike = {
      usable: false,
      async connect() {
        log.push(`connect ${id}`);
        c.usable = true;
      },
      async logout() {
        c.usable = false;
      },
      on() {},
      async mailboxOpen() {
        return { uidValidity: 123n, uidNext: Math.max(0, ...uids) + 1 };
      },
      // 和真服务器一样：「N:*」里 * 是最大的 UID，N 比它大时区间倒过来，返回最后一封
      async search(q) {
        const from = Number(q.uid.split(":")[0]);
        const max = Math.max(...uids);
        return uids.filter((u) => u >= Math.min(from, max) && u <= Math.max(from, max)).reverse();
      },
      async fetchOne(seq) {
        if (seq === "13") throw new Error("connection reset");
        return { source: Buffer.from(`mail ${seq}`) };
      },
      async messageFlagsAdd() {
        return true;
      },
    };
    return c;
  };
  return make;
}

describe("imapMailbox", () => {
  it("only returns UIDs after the last one handled, in order, even when N:* comes back with the last mail", async () => {
    const box = imapMailbox(fakeImap([10, 12, 11], []));
    expect(await box.open()).toEqual({ uidValidity: "123", uidNext: 13 });
    expect(await box.newUids(10)).toEqual([11, 12]);
    expect(await box.newUids(12)).toEqual([]);
  });

  it("reconnects on the next call after a connection error", async () => {
    const log: string[] = [];
    const box = imapMailbox(fakeImap([12, 13], log));
    expect((await box.source(12))?.toString()).toBe("mail 12");
    await expect(box.source(13)).rejects.toThrow("connection reset");
    expect((await box.source(12))?.toString()).toBe("mail 12");
    expect(log).toEqual(["connect 1", "connect 2"]);
  });
});
