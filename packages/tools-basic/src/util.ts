import { constants } from "node:fs";
import { open, readlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ToolOutput } from "@retinuum/loop";

export const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }] });
export const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true });

export const resolvePath = (cwd: string, path: string) => (isAbsolute(path) ? path : resolve(cwd, path));

const O_NOFOLLOW_ANY = 0x20000000; // macOS：路径里任何一段是符号链接都打不开（Node 没导出这个常量）

/**
 * 打开文件。pinned（非主人的线，路径是 confine 给的真实路径）：打开的必须就是检查过的那个，
 * 中间有一段被换成符号链接就报错（防 confine 检查之后、打开之前被群的命令调包）。
 * - macOS：O_NOFOLLOW_ANY，内核在打开的同时判断整条路径。
 * - Linux：O_NOFOLLOW 管最后一段；打开后看 /proc/self/fd/N 指向的真实路径，和给的不一样就关掉报错。
 *   带 O_CREAT 时调包能在外面留下一个空文件（内容没写），见 docs/block6-decisions.md。
 * 不截断：要清空的在确认之后自己 truncate。
 */
export async function openFile(path: string, flags: number, pinned = false): Promise<FileHandle> {
  if (!pinned) return open(path, flags, 0o666);
  const darwin = process.platform === "darwin";
  const swapped = new Error(`${path} 的路径里有符号链接（可能刚被换过），不碰`);
  const fh = await open(path, flags | (darwin ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW), 0o666).catch((err: NodeJS.ErrnoException) => {
    throw err.code === "ELOOP" ? swapped : err;
  });
  if (!darwin && (await readlink(`/proc/self/fd/${fh.fd}`).catch(() => "")) !== path) {
    await fh.close();
    throw swapped;
  }
  return fh;
}

/**
 * 打开普通文件（read/edit/write 用）。O_NONBLOCK 打开：管道、设备一打开就会把 libuv 线程池的线程永远卡住
 * （fs/dns/crypto 共用，几次就卡死整个网关）；打开后看是不是普通文件，不是就关掉报错。普通文件上 O_NONBLOCK 没有作用。
 */
export async function openRegular(path: string, flags: number, pinned = false): Promise<FileHandle> {
  const odd = new Error(`${path} 不是普通文件（管道、设备、目录之类），不碰`);
  const fh = await openFile(path, flags | constants.O_NONBLOCK, pinned).catch((err: NodeJS.ErrnoException) => {
    throw err.code === "ENXIO" ? odd : err; // 只写打开没人读的管道
  });
  if (!(await fh.stat().catch(() => undefined))?.isFile()) {
    await fh.close();
    throw odd;
  }
  return fh;
}

/** 从头写入整个内容（先自己 truncate）。 */
export async function writeAll(fh: FileHandle, data: string) {
  const buf = Buffer.from(data);
  for (let off = 0; off < buf.length; ) off += (await fh.write(buf, off, buf.length - off, off)).bytesWritten;
}

export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const clipKeep = (max: number) => Math.floor((max - 40) / 2);
const clipNote = (omitted: number) => `\n…（省略了 ${omitted} 个字符）…\n`;

/** 超过 max 字符只留头尾，中间标注省略了多少。 */
export function clipMiddle(s: string, max = 30000): string {
  if (s.length <= max) return s;
  const keep = clipKeep(max);
  return `${s.slice(0, keep)}${clipNote(s.length - keep * 2)}${s.slice(-keep)}`;
}

/** 边收边截的输出缓冲：只留开头和结尾，内存有上限；结果和 clipMiddle(全部输出) 一样。 */
export class HeadTail {
  private head = "";
  private tail = "";
  private total = 0;
  constructor(private readonly max = 30000) {}
  push(s: string) {
    this.total += s.length;
    const keep = clipKeep(this.max);
    if (this.head.length < keep) {
      const take = keep - this.head.length;
      this.head += s.slice(0, take);
      s = s.slice(take);
    }
    if (!s) return;
    this.tail += s;
    if (this.tail.length > 2 * keep) this.tail = this.tail.slice(-keep);
  }
  /** 目前在内存里攒了多少字符。 */
  held() {
    return this.head.length + this.tail.length;
  }
  text() {
    if (this.total <= this.max) return this.head + this.tail;
    const keep = clipKeep(this.max);
    return `${this.head}${clipNote(this.total - keep * 2)}${this.tail.slice(-keep)}`;
  }
}
