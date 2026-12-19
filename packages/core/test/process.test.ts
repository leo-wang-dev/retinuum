import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { groupAlive, reapOrphan } from "../src/index.ts";

/** 起一个和 bash 工具一样的独立进程组，进程组号 = bash 的 pid。 */
function orphan(cmd = "sleep 30") {
  const startedAt = Date.now();
  const child = spawn("bash", ["-lc", cmd], { detached: true, stdio: "ignore" });
  child.unref();
  const exited = new Promise((r) => child.once("exit", r));
  return { pgid: child.pid!, command: `bash -lc ${cmd}`, startedAt, exited };
}
const settle = () => new Promise((r) => setTimeout(r, 300));

describe("orphan reaping", () => {
  it("kills a live process group that matches", async () => {
    const p = orphan();
    await settle();
    expect(groupAlive(p.pgid)).toBe(true);
    expect(reapOrphan(p)).toBe("killed");
    await settle();
    expect(groupAlive(p.pgid)).toBe(false);
  });

  it("reports gone when the group already exited", async () => {
    const p = orphan("true");
    // 等它真的退出并被收走（固定等 300ms 在忙的 CI 上不够：bash -l 读配置慢，没收走前是僵尸，进程组还在）
    await p.exited;
    expect(reapOrphan(p)).toBe("gone");
  });

  it("never kills a group whose leader started at another time (pid reused or rebooted)", async () => {
    const p = orphan();
    await settle();
    expect(reapOrphan({ ...p, startedAt: p.startedAt - 3_600_000 })).toBe("gone");
    expect(groupAlive(p.pgid)).toBe(true);
    process.kill(-p.pgid, "SIGKILL");
  });

});
