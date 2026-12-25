import { renameSync, rmSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadKey } from "@retinuum/core";
import type { ToolContext } from "@retinuum/loop";
import { beforeEach, describe, expect, it } from "vitest";
import { basicTools, bash, edit, read, SENT_FILE_PREFIX, write, type Confine } from "../src/index.ts";
import { HeadTail, clipMiddle } from "../src/util.ts";

const key: ThreadKey = { persona: "main", thread: "t", trust: { kind: "owner", id: "leo" } };
let ctx: ToolContext;

beforeEach(async () => {
  ctx = { cwd: await mkdtemp(join(tmpdir(), "retinuum-tools-")), signal: new AbortController().signal, key };
});

const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("basic tools", () => {
  it("declares idempotency", () => {
    expect(Object.fromEntries(basicTools().map((t) => [t.tool.name, t.idempotent]))).toEqual({
      read: true,
      write: false,
      edit: false,
      send_file: true,
      bash: false,
    });
  });

  it("write then read returns the same content (relative to cwd)", async () => {
    const w = await write.execute({ path: "sub/a.txt", content: "line1\nline2\nline3" }, ctx);
    expect(w.isError).toBeFalsy();
    expect(await readFile(join(ctx.cwd, "sub/a.txt"), "utf8")).toBe("line1\nline2\nline3");
    expect(text(await read.execute({ path: "sub/a.txt" }, ctx))).toBe("line1\nline2\nline3");
  });

  it("read honours offset and limit (1-based lines)", async () => {
    await writeFile(join(ctx.cwd, "a.txt"), "l1\nl2\nl3\nl4");
    expect(text(await read.execute({ path: "a.txt", offset: 2, limit: 2 }, ctx))).toBe("l2\nl3");
  });

  it("read of a missing file is an error result, not a throw", async () => {
    expect((await read.execute({ path: "nope.txt" }, ctx)).isError).toBe(true);
  });

  it("edit replaces a unique match", async () => {
    await writeFile(join(ctx.cwd, "a.txt"), "hello world");
    const r = await edit.execute({ path: "a.txt", old_text: "world", new_text: "leo" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(await readFile(join(ctx.cwd, "a.txt"), "utf8")).toBe("hello leo");
  });

  it("edit with non-unique old_text is an error and leaves the file unchanged", async () => {
    await writeFile(join(ctx.cwd, "a.txt"), "ab ab");
    const r = await edit.execute({ path: "a.txt", old_text: "ab", new_text: "x" }, ctx);
    expect(r.isError).toBe(true);
    expect(await readFile(join(ctx.cwd, "a.txt"), "utf8")).toBe("ab ab");
  });

  it("bash runs in cwd", async () => {
    expect(text(await bash.execute({ command: "echo hi" }, ctx)).trim()).toBe("hi");
    await writeFile(join(ctx.cwd, "marker"), "");
    expect(text(await bash.execute({ command: "ls" }, ctx))).toContain("marker");
  });

  it("bash takes extra environment variables for the command (the vault puts secrets here)", async () => {
    expect(text(await bash.execute({ command: 'echo "$GREETING-$HOME"', env: { GREETING: "你好" } }, ctx)).trim()).toBe(`你好-${process.env.HOME}`);
    expect(process.env.GREETING).toBeUndefined();
  });

  it("bash non-zero exit is an error with the exit code", async () => {
    const r = await bash.execute({ command: "echo oops >&2; exit 3" }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("oops");
    expect(text(r)).toContain("3");
  });

  it("bash reports its process group before the command finishes", async () => {
    const seen: { pgid: number; command: string; alive: boolean }[] = [];
    const out = await bash.execute(
      { command: "echo hi" },
      {
        ...ctx,
        onProcess: async (p) => {
          let alive = true;
          try {
            process.kill(-p.pgid, 0);
          } catch {
            alive = false;
          }
          seen.push({ pgid: p.pgid, command: p.command, alive });
        },
      },
    );
    expect(out.isError).toBeFalsy();
    expect(seen).toEqual([{ pgid: expect.any(Number), command: "bash -lc echo hi", alive: true }]);
  });

  it("bash timeout is an error and kills the whole process group", async () => {
    // 超时给 2 秒：bash -lc 是登录 shell，忙的 CI 上光启动就可能过 300ms，孙进程号还没写下来就被杀了
    const r = await bash.execute({ command: "sleep 30 & echo $! > child.pid; wait", timeout_ms: 2000 }, ctx);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/timed out/i);
    const childPid = Number(await readFile(join(ctx.cwd, "child.pid"), "utf8"));
    // 被杀的孙进程交给 init 收尸，忙的 CI 上 100ms 不一定收完（收完前是僵尸，kill(pid, 0) 还算活着）：最多等 5 秒
    for (let i = 0; i < 50 && alive(childPid); i++) await new Promise((res) => setTimeout(res, 100));
    expect(alive(childPid)).toBe(false);
  });

  it("bash abort signal kills the process", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const started = Date.now();
    const r = await bash.execute({ command: "sleep 30" }, { ...ctx, signal: ac.signal });
    expect(r.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("bash truncates huge output keeping head and tail", async () => {
    const r = await bash.execute({ command: "echo START; head -c 100000 /dev/zero | tr '\\0' x; echo; echo END" }, ctx);
    const out = text(r);
    expect(out.length).toBeLessThan(31000);
    expect(out).toContain("START");
    expect(out).toContain("END");
    expect(out).toMatch(/省略了 \d+ 个字符/);
  });

  it("bash keeps only head and tail of huge output", async () => {
    const r = await bash.execute({ command: "head -c 5000000 /dev/zero | tr '\\0' 'x'; echo END" }, ctx);
    const t = text(r);
    expect(t.length).toBeLessThan(70_000);
    expect(t).toContain("省略");
    expect(t.trimEnd().endsWith("END")).toBe(true);
  });

  it("HeadTail keeps bounded memory and matches clipMiddle", () => {
    const buf = new HeadTail(30000);
    let all = "";
    for (let i = 0; i < 5000; i++) {
      const chunk = `${i}:` + "y".repeat(1000) + "\n";
      buf.push(chunk);
      all += chunk;
      expect(buf.held()).toBeLessThanOrEqual(2 * 30000 + 1000);
    }
    expect(buf.text()).toBe(clipMiddle(all));
    const small = new HeadTail(30000);
    small.push("abc");
    expect(small.text()).toBe("abc");
  });
});

describe.skipIf(process.platform === "win32")("named pipes", () => {
  // 打开管道会卡住 libuv 的线程池线程（fs/dns/crypto 共用，几次就把网关卡死）：必须马上报错，不能等
  it("read / edit / write refuse a FIFO at once instead of blocking", async () => {
    const { execFileSync } = await import("node:child_process");
    const { closeSync, constants, openSync } = await import("node:fs");
    const fifo = join(ctx.cwd, "p");
    execFileSync("mkfifo", [fifo]);
    const within = <T,>(p: Promise<T>) => Promise.race([p, new Promise<"hung">((r) => setTimeout(() => r("hung"), 2000))]);
    try {
      for (const r of [
        await within(read.execute({ path: "p" }, ctx)),
        await within(edit.execute({ path: "p", old_text: "a", new_text: "b" }, ctx)),
        await within(write.execute({ path: "p", content: "x" }, ctx)),
      ]) {
        expect(r).not.toBe("hung");
        expect(r !== "hung" && text(r)).toContain("不是普通文件");
      }
    } finally {
      closeSync(openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK)); // 修坏了时放开卡住的线程，测试进程能退出
    }
  });
});

describe("send_file", () => {
  it("accepts a regular file and gives its real path; refuses a directory, a missing file and one over the limit", async () => {
    const { sendFile, MAX_SEND_BYTES, SENT_FILE_PREFIX } = await import("../src/index.ts");
    const { truncate, mkdir, realpath } = await import("node:fs/promises");
    await writeFile(join(ctx.cwd, "报告.pdf"), "x");
    const r = await sendFile.execute({ path: "报告.pdf" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(text(r)).toBe(SENT_FILE_PREFIX + (await realpath(join(ctx.cwd, "报告.pdf"))));
    await mkdir(join(ctx.cwd, "d"));
    expect((await sendFile.execute({ path: "d" }, ctx)).isError).toBe(true);
    expect((await sendFile.execute({ path: "nope" }, ctx)).isError).toBe(true);
    await writeFile(join(ctx.cwd, "big"), "");
    await truncate(join(ctx.cwd, "big"), MAX_SEND_BYTES + 1);
    expect(text(await sendFile.execute({ path: "big" }, ctx))).toContain("超过");
    expect(sendFile.outbound).toBe(true);
  });
});

describe("confined file tools: the path can't be swapped between confine and the open (TOCTOU)", () => {
  const group: ThreadKey = { persona: "main", thread: "g", trust: { kind: "group", id: "g1" } };
  let work: string;
  let outside: string;
  let g: ToolContext;
  const byName = (confine: Confine) => Object.fromEntries(basicTools({ confine }).map((t) => [t.tool.name, t]));

  beforeEach(async () => {
    const root = await realpath(ctx.cwd);
    work = join(root, "work");
    outside = join(root, "outside");
    await mkdir(join(work, "sub"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "SECRET");
    await writeFile(join(work, "sub", "secret.txt"), "mine");
    await writeFile(join(work, "f.txt"), "mine");
    g = { ...ctx, key: group };
  });

  /** 像 confine 一样给出工作目录里的路径（检查时确实在里面）；返回之前，群的命令（模拟）把 victim 换成指向 target 的符号链接。 */
  const swapping = (victim: string, target: string): Confine => (_k, _c, path) => {
    renameSync(join(work, victim), join(work, `${victim}.real`));
    symlinkSync(target, join(work, victim));
    return join(work, path);
  };
  const restore = (victim: string) => {
    rmSync(join(work, victim));
    renameSync(join(work, `${victim}.real`), join(work, victim));
  };
  const calls = [["read", {}], ["write", { content: "PWNED" }], ["edit", { old_text: "SECRET", new_text: "PWNED" }], ["send_file", {}]] as const;

  it("a directory swapped for a symlink: read / write / edit / send_file all refuse, the outside file is untouched", async () => {
    for (const [name, args] of calls) {
      const r = await byName(swapping("sub", outside))[name]!.execute({ path: "sub/secret.txt", ...args }, g);
      restore("sub");
      expect(r.isError, name).toBe(true);
      expect(text(r)).not.toContain("SECRET");
    }
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("SECRET");
  });

  it("the file itself swapped for a symlink: refused too", async () => {
    for (const [name, args] of calls) {
      const r = await byName(swapping("f.txt", join(outside, "secret.txt")))[name]!.execute({ path: "f.txt", ...args }, g);
      restore("f.txt");
      expect(r.isError, name).toBe(true);
      expect(text(r)).not.toContain("SECRET");
    }
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("SECRET");
  });

  it("without a swap the confined tools work as usual (new nested dirs, overwrite, edit, send_file)", async () => {
    const tools = byName((_k, _c, p) => join(work, p));
    expect((await tools.write!.execute({ path: "new/deep/a.txt", content: "abc def" }, g)).isError).toBeFalsy();
    expect((await tools.edit!.execute({ path: "new/deep/a.txt", old_text: "abc", new_text: "x" }, g)).isError).toBeFalsy();
    expect(text(await tools.read!.execute({ path: "new/deep/a.txt" }, g))).toBe("x def");
    expect((await tools.write!.execute({ path: "sub/secret.txt", content: "短" }, g)).isError).toBeFalsy();
    expect(await readFile(join(work, "sub", "secret.txt"), "utf8")).toBe("短");
    expect(text(await tools.send_file!.execute({ path: "f.txt" }, g))).toBe(SENT_FILE_PREFIX + join(work, "f.txt"));
  });
});
