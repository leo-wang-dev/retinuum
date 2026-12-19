import { spawn } from "node:child_process";
import { int, map, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { ThreadKey } from "@retinuum/core";
import { wrapExternal, type ToolDefinition, type ToolOutput } from "@retinuum/loop";
import { HeadTail, fail, ok } from "./util.ts";

const params = obj({
  command: str({ description: "在工作目录下用 bash 执行的命令" }),
  timeout_ms: opt(int({ description: "超时毫秒数，默认 120000", minimum: 1 })),
  env: opt(map(str(), { description: "给这条命令加的环境变量（命令里用 $名字）" })),
});

/** 沙箱包装（见 @retinuum/sandbox）：命令换成在沙箱里跑的样子；结束时告诉我们这期间联没联网。 */
export type BashWrap = (command: string, key: ThreadKey, cwd: string) => Promise<{ command: string; cwd?: string; finish(): { networked: boolean } }>;

export function bashTool(o: { wrap?: BashWrap } = {}): ToolDefinition<Static<typeof params>> {
  return {
    tool: { name: "bash", description: "执行 shell 命令，返回合并后的 stdout/stderr。", parameters: params },
    idempotent: false,
    outbound: true, // 命令能联网、能改系统：本轮读过外部内容后要先问主人
    async execute({ command, timeout_ms = 120_000, env }, ctx) {
      // detached 让子进程自成一个进程组，超时/中断时能连它派生的孙进程一起杀掉
      const startedAt = Date.now();
      const w = o.wrap ? await o.wrap(command, ctx.key, ctx.cwd) : undefined;
      const child = w
        ? spawn("bash", ["-c", w.command], { cwd: w.cwd ?? ctx.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) })
        : spawn("bash", ["-lc", command], { cwd: ctx.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) });
      const result = new Promise<ToolOutput>((done) => {
        // 边收边截，命令输出再多内存也有上限；按 utf8 解码，多字节字符不会被块边界切坏
        const out = new HeadTail();
        let killedFor: string | undefined;
        child.stdout.setEncoding("utf8").on("data", (d: string) => out.push(d));
        child.stderr.setEncoding("utf8").on("data", (d: string) => out.push(d));

        const kill = (why: string) => {
          if (killedFor) return;
          killedFor = why;
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            // 进程组已经退出
          }
        };
        const timer = setTimeout(() => kill(`timed out after ${timeout_ms}ms`), timeout_ms);
        const onAbort = () => kill("aborted");
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });

        child.on("close", (code) => {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          let body = out.text();
          // 沙箱里联过网：输出可能来自网页，包好标记，并让这一轮沾染
          const networked = w?.finish().networked ?? false;
          if (networked) body = wrapExternal(body, "联过网的命令");
          const r = killedFor ? fail(`${body}\n[${killedFor}]`.trimStart()) : code !== 0 ? fail(`${body}\n[exit code ${code}]`.trimStart()) : ok(body);
          done(networked ? { ...r, external: true } : r);
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          w?.finish();
          done(fail(err.message));
        });
      });
      // 监听都挂好之后再上报进程组，命令结束的事件不会丢
      if (child.pid) await ctx.onProcess?.({ pgid: child.pid, command: `bash -lc ${command}`, startedAt });
      return result;
    },
  };
}

export const bash = bashTool();
