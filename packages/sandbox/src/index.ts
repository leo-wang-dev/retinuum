import { mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { ThreadKey } from "@retinuum/core";

/** bash 工具拿到的包装：在沙箱里跑的命令、它的工作目录；命令结束时问 finish 这期间联没联网。 */
export interface Wrapped {
  command: string;
  cwd?: string;
  finish(): { networked: boolean };
}
export type Wrap = (command: string, key: ThreadKey, cwd: string) => Promise<Wrapped>;

export interface SandboxOptions {
  /** 主人的数据目录（日志、记忆）：非主人的线读不到。 */
  dataDir: string;
  /** 非主人的线各自的工作目录放在这下面：<workRoot>/<分身>/<线>/。 */
  workRoot: string;
  /** 密钥仓库：这些环境变量在沙箱里只是替身，真值只在发往各自的 hosts 时由代理换上。 */
  vault?: VaultEntry[];
}

export interface VaultEntry {
  name: string;
  hosts: string[];
}

/** 读 RETINUUM_VAULT：`名字=host,host; 名字=host`。放在进程环境里，模型改不了。 */
export function parseVault(spec: string | undefined): VaultEntry[] {
  return (spec ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [name, hosts = ""] = s.split("=", 2).map((x) => x.trim());
      const list = hosts.split(",").map((h) => h.trim()).filter(Boolean);
      if (!name || list.length === 0) throw new Error(`RETINUUM_VAULT 里的 ${s} 没写发往哪些 host`);
      return { name, hosts: list };
    });
}

// 看着像密钥的环境变量：不在仓库里的，沙箱里拿不到
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD)$/i;

/**
 * 沙箱（可选，默认不开）：bash 命令跑在系统沙箱里（macOS Seatbelt / Linux bwrap，用 Anthropic 的 sandbox-runtime），
 * 联网只能经过它在本进程里开的代理，每个连接都问我们一句。用它做两件模型做不了的事：
 * 1. 联过网的命令，输出按外部内容对待（沾染规则接着管）；
 * 2. 非主人的线（群、访客、别的分身）看不到主人的数据，也不能联网。
 * 哪条命令发起的连接，代理不告诉我们：连接来的时候，正在跑的命令都算联过网（宁可多标）。
 */
export async function createSandbox(o: SandboxOptions): Promise<{ wrap: Wrap; stop(): Promise<void> }> {
  if (!SandboxManager.isSupportedPlatform()) throw new Error("这个系统上用不了沙箱（支持 macOS 和装了 bubblewrap 的 Linux）");
  const running = new Map<number, { owner: boolean; networked: boolean }>();
  let next = 0;
  const vault = o.vault ?? [];
  const inVault = new Set(vault.map((v) => v.name));
  const config: SandboxRuntimeConfig = {
    // 不列任何放行的域名：每个连接都进下面的回调。
    // 有密钥要换才拆 TLS（拆了以后个别带证书固定的工具会连不上）
    network: { allowedDomains: [], deniedDomains: [], ...(vault.length ? { tlsTerminate: {} } : {}) },
    // 主人的线：读不限，写限在家目录和临时目录（沙箱本来就是主人自己选择开的）
    filesystem: { denyRead: [], allowWrite: [homedir(), tmpdir()], denyWrite: [] },
    credentials: {
      envVars: [
        ...vault.map((v) => ({ name: v.name, mode: "mask" as const, injectHosts: v.hosts })),
        ...Object.keys(process.env)
          .filter((n) => SECRET_NAME.test(n) && !inVault.has(n))
          .map((name) => ({ name, mode: "deny" as const })),
      ],
    },
  };
  await SandboxManager.initialize(config, async () => {
    const now = [...running.values()];
    if (now.length === 0) return { allow: false, reason: "命令已经结束，后台留下的进程不能联网" };
    if (now.some((r) => !r.owner)) return { allow: false, reason: "这条对话不能联网；要看网页用 web_fetch" };
    for (const r of now) r.networked = true;
    return true;
  });
  return {
    async wrap(command, key, cwd) {
      const id = ++next;
      const owner = key.trust.kind === "owner";
      running.set(id, { owner, networked: false });
      let custom: Partial<SandboxRuntimeConfig> | undefined;
      let dir: string | undefined;
      if (!owner) {
        // 非主人的线：只看得到自己的工作目录，家目录和主人的数据都读不到
        dir = join(o.workRoot, key.persona, key.thread);
        mkdirSync(dir, { recursive: true });
        custom = { filesystem: { denyRead: [homedir(), o.dataDir], allowRead: [dir], allowWrite: [dir, tmpdir()], denyWrite: [] } };
      }
      try {
        const wrapped = await SandboxManager.wrapWithSandbox(command, "bash", custom);
        return {
          command: wrapped,
          cwd: dir ?? cwd,
          finish: () => {
            const r = running.get(id);
            running.delete(id);
            return { networked: r?.networked ?? false };
          },
        };
      } catch (err) {
        running.delete(id);
        throw err;
      }
    },
    stop: () => SandboxManager.reset(),
  };
}
