import { execFileSync } from "node:child_process";

/**
 * 工具起的独立进程组（如 bash 命令），记在日志里，供续跑时清理残留。
 * startedAt：起进程时的毫秒时间戳，用来确认进程号没有被别的进程复用；command 只是给人看的。
 */
export type ProcessInfo = { pgid: number; command: string; startedAt: number };

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 组长进程的启动时间（毫秒，秒级精度）；进程不在返回 undefined。 */
function leaderStart(pgid: number): number | undefined {
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pgid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
    const t = Date.parse(out);
    return Number.isNaN(t) ? undefined : t;
  } catch {
    return undefined;
  }
}

/**
 * 杀掉上次进程被杀后残留的进程组。
 * 为了不误杀：组长进程的启动时间和记录对不上（进程号被复用，或机器重启过），一律当作已经不在，不动它。
 * 不比命令行：bash -c 只跑一条命令时会把自己替换成那个命令，命令行会变，启动时间不变。
 */
export function reapOrphan(p: ProcessInfo): "killed" | "gone" {
  if (!groupAlive(p.pgid)) return "gone";
  const start = leaderStart(p.pgid);
  if (start === undefined || Math.abs(start - p.startedAt) > 3000) return "gone";
  try {
    process.kill(-p.pgid, "SIGKILL");
    return "killed";
  } catch {
    return "gone";
  }
}
