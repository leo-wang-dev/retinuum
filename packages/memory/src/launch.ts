import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ClaudeMemWorker {
  baseUrl: string;
  stop(): Promise<void>;
}

export interface ClaudeMemLaunch {
  /** 数据目录：数据库、日志、它自己的设置都在这里；HOME 也指到这里下面，不碰本机 ~/.claude-mem。 */
  dataDir: string;
  port: number;
  /** 总结用的模型（OpenAI 兼容接口，例如百炼）。 */
  llm: { baseUrl: string; apiKey: string; model: string };
  /** bun 可执行文件；claude-mem 用 bun:sqlite，只能用 bun 跑。 */
  bun?: string;
  mode?: string;
  modesDir?: string;
  readyTimeoutMs?: number;
}

const here = dirname(fileURLToPath(import.meta.url));
export const BUNDLED_MODES_DIR = join(here, "../modes");

/** 找装好的 claude-mem 包目录（它的 exports 不让 resolve package.json，只能沿 node_modules 查找路径找）。 */
function claudeMemDir(): string {
  for (const p of createRequire(import.meta.url).resolve.paths("claude-mem") ?? []) {
    if (existsSync(join(p, "claude-mem/plugin/scripts/worker-service.cjs"))) return join(p, "claude-mem");
  }
  throw new Error("找不到 claude-mem 包（packages/memory 的依赖）");
}

const pidFile = (o: { dataDir: string }) => join(o.dataDir, "retinuum-worker.pid");

/**
 * 上次的主进程被硬杀（SIGKILL、掉电后进程还在的容器）时 exit 钩子跑不到，worker 留下来占着端口，
 * 这次就起不来、悄悄不带长期记忆。worker.pid 记着上次起的那个：端口上答话的正是它，就是我们自己留下的，收掉。
 * （调用方拿着这个数据目录的锁，同一个目录不会有两家在用。）端口上是别的进程就不动它，后面照常报「端口被占」。
 */
async function reapOrphan(o: { dataDir: string; port: number }): Promise<void> {
  if (!existsSync(pidFile(o))) return;
  const pid = Number(readFileSync(pidFile(o), "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return;
  const h = (await fetch(`http://127.0.0.1:${o.port}/api/health`, { signal: AbortSignal.timeout(2000) })
    .then((r) => r.json())
    .catch(() => undefined)) as { pid?: number } | undefined;
  if (h?.pid !== pid) return;
  try {
    process.kill(-pid, "SIGKILL"); // detached 起的，进程号就是进程组号
  } catch {
    return;
  }
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // 端口要等真正放开
  for (let i = 0; i < 50; i++) {
    if (!(await fetch(`http://127.0.0.1:${o.port}/api/health`, { signal: AbortSignal.timeout(500) }).then(() => true, () => false))) break;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** 起一个只属于我们的 claude-mem worker（personal-assistant 模式、只用 SQLite 全文检索），等它健康后返回。 */
export async function startClaudeMem(o: ClaudeMemLaunch): Promise<ClaudeMemWorker> {
  const pkg = claudeMemDir();
  mkdirSync(join(o.dataDir, "home"), { recursive: true });
  await reapOrphan(o);
  const log = openSync(join(o.dataDir, "worker.log"), "a");
  const child = spawn(o.bun ?? "bun", [join(pkg, "plugin/scripts/worker-service.cjs"), "--daemon"], {
    cwd: o.dataDir,
    detached: true, // 自成进程组，stop 时连它起的子进程一起结束
    stdio: ["ignore", log, log],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(o.dataDir, "home"),
      CLAUDE_MEM_DATA_DIR: o.dataDir,
      CLAUDE_MEM_WORKER_PORT: String(o.port),
      CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
      CLAUDE_MEM_MODE: o.mode ?? "personal-assistant",
      CLAUDE_MEM_MODES_DIR: o.modesDir ?? BUNDLED_MODES_DIR,
      CLAUDE_MEM_CHROMA_ENABLED: "false",
      CLAUDE_MEM_PROVIDER: "openai-compatible",
      CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: o.llm.baseUrl,
      CLAUDE_MEM_OPENAI_COMPAT_API_KEY: o.llm.apiKey,
      CLAUDE_MEM_OPENAI_COMPAT_MODEL: o.llm.model,
    },
  });
  closeSync(log);
  writeFileSync(pidFile(o), String(child.pid));
  let exited = false;
  const gone = new Promise<void>((r) => child.once("exit", () => ((exited = true), r())));
  // 主进程退出（含崩溃后的 exit、被 SIGTERM/SIGHUP 时由调用方 exit）时带走 worker：detached 的进程组不会自己跟着死
  const killOnExit = () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}
  };
  process.once("exit", killOnExit);
  const baseUrl = `http://127.0.0.1:${o.port}`;
  const stop = async () => {
    process.off("exit", killOnExit);
    rmSync(pidFile(o), { force: true });
    if (exited) return;
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {}
    const t = setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    }, 5000);
    await gone;
    clearTimeout(t);
  };
  const deadline = Date.now() + (o.readyTimeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    if (exited) {
      process.off("exit", killOnExit);
      throw new Error(`claude-mem 启动失败（端口 ${o.port} 可能被别的 worker 占着），看 ${join(o.dataDir, "worker.log")}`);
    }
    try {
      // 每次探测都限时：worker 卡在启动时会接了连接不回，不限时就永远等下去，过了期限也收不掉它
      const h = (await (await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) })).json()) as { status?: string; initialized?: boolean; pid?: number };
      // 端口上可能是别人的 worker（另一个 Retinuum、上次留下的）：只认自己起的这个进程
      if (h.status === "ok" && h.pid !== child.pid) {
        await stop();
        throw new Error(`端口 ${o.port} 上已经有别的 claude-mem（pid ${h.pid}），不连它`);
      }
      if (h.status === "ok" && h.initialized) return { baseUrl, stop };
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("端口")) throw err;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  await stop();
  throw new Error(`claude-mem ${o.readyTimeoutMs ?? 30_000}ms 内没有就绪，看 ${join(o.dataDir, "worker.log")}`);
}
