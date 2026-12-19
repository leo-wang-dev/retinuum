import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { threadWorkDir, type ThreadKey } from "@retinuum/core";

/** bash 工具拿到的包装：在沙箱里跑的命令、它的工作目录；命令结束时问 finish 这期间联没联网。 */
/** sandbox-runtime 自带的小程序（Linux 的 seccomp 过滤器）所在目录。 */
const srtVendor = join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime")), "..", "vendor");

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

/**
 * 数据目录里存着密钥的文件（相对数据目录）：密钥仓库（文件版的钥匙和密文）、网关口令、令牌和配对码的哈希、
 * webhook 的密钥、推送的私钥和审批签名的密钥。开了沙箱时所有线的命令都读不到（第 12–13 块评审 #5）。
 */
export const DATA_SECRETS = ["vault.key", "vault.json", "gateway.token", "clients.json", "pairings.json", "hooks.json", join("push", "vapid.json")];

// 看着像密钥的环境变量：不在仓库里的，沙箱里拿不到
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASS|PAT|CREDENTIALS?)$/i;

/**
 * 沙箱（可选，默认不开）：bash 命令跑在系统沙箱里（macOS Seatbelt / Linux bwrap，用 Anthropic 的 sandbox-runtime），
 * 联网只能经过它在本进程里开的代理，每个连接都问我们一句。用它做两件模型做不了的事：
 * 1. 联过网的命令，输出按外部内容对待（沾染规则接着管）；
 * 2. 非主人的线（群、访客、别的分身）看不到主人的数据，也不能联网。
 * 代理的回调只说连哪（host:port），不说是哪条命令：连接来的时候，正在跑的主人命令都算联过网（宁可多标）。
 */
export interface Sandbox {
  wrap: Wrap;
  /** 文件工具用：把路径解析成这条线能用的绝对路径；非主人的线出了自己的目录（含经符号链接）就报错。 */
  confine(key: ThreadKey, cwd: string, path: string): string;
  stop(): Promise<void>;
}

export async function createSandbox(o: SandboxOptions): Promise<Sandbox> {
  if (!SandboxManager.isSupportedPlatform()) throw new Error("这个系统上用不了沙箱（支持 macOS 和装了 bubblewrap 的 Linux）");
  const running = new Map<number, { networked: boolean }>(); // 正在跑的主人命令
  let next = 0;
  let token: string | undefined; // 代理的口令，整个会话一个
  const vault = o.vault ?? [];
  const inVault = new Set(vault.map((v) => v.name));
  // 每次包装时重新看环境：启动后才设的密钥也扣下
  const credentials = () => ({
    envVars: [
      ...vault.map((v) => ({ name: v.name, mode: "mask" as const, injectHosts: v.hosts })),
      ...Object.keys(process.env)
        .filter((n) => SECRET_NAME.test(n) && !inVault.has(n))
        .map((name) => ({ name, mode: "deny" as const })),
    ],
  });
  // 数据目录里的密钥文件：每次包装时看哪些在（Linux 上 bwrap 给不存在的路径要在宿主上建占位文件，只列在的）
  const secretFiles = () => DATA_SECRETS.map((f) => join(o.dataDir, f)).filter((f) => existsSync(f));
  // 主人的线：读不限（除了上面的密钥文件）；写限在家目录和临时目录，但不能写 Retinuum 自己的数据（日志、记忆、分身）——
  // 那些只走 write/edit 工具，联过网的命令不能绕过沾染规则去改
  const ownerFs = () => ({ denyRead: secretFiles(), allowWrite: [homedir(), tmpdir()], denyWrite: [o.dataDir] });
  const config: SandboxRuntimeConfig = {
    // 不列任何放行的域名：每个连接都进下面的回调。
    // 有密钥要换才拆 TLS（拆了以后个别带证书固定的工具会连不上）
    network: { allowedDomains: [], deniedDomains: [], ...(vault.length ? { tlsTerminate: {} } : {}) },
    filesystem: ownerFs(),
    credentials: credentials(),
  };
  // 能连到代理的只有主人的命令（非主人的命令拿到的是假口令，见 wrap）
  await SandboxManager.initialize(config, async () => {
    if (running.size === 0) return { allow: false, reason: "命令已经结束，后台留下的进程不能联网" };
    for (const r of running.values()) r.networked = true;
    return true;
  });

  const workDir = (key: ThreadKey) => {
    const dir = threadWorkDir(o.workRoot, key);
    mkdirSync(dir, { recursive: true });
    return realpathSync(dir);
  };

  return {
    async wrap(command, key, cwd) {
      if (key.trust.kind === "owner") {
        const id = ++next;
        running.set(id, { networked: false });
        try {
          const wrapped = await SandboxManager.wrapWithSandbox(command, "bash", { filesystem: ownerFs(), credentials: credentials() });
          return {
            command: wrapped,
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
      }
      // 非主人的线：只看得到自己的工作目录（临时文件也放这里），家目录、主人的数据、共用的临时目录都碰不到
      const dir = workDir(key);
      const shared = [homedir(), o.dataDir, tmpdir(), realpathSync("/tmp")];
      const inner = `export TMPDIR=${quote(join(dir, ".tmp"))}; mkdir -p "$TMPDIR"\n${command}`;
      const wrapped = await SandboxManager.wrapWithSandbox(inner, "bash", {
        // Linux 上 srt 在沙箱里要跑它自带的 seccomp 小程序，装在 node_modules 里（常在家目录下）：要读得到
        filesystem: { denyRead: [...shared, ...secretFiles()], allowRead: [dir, srtVendor], allowWrite: [dir], denyWrite: [] },
        credentials: credentials(),
      });
      // 也不能联网：把代理口令换成假的。这条命令和它留下的任何进程都过不了代理，
      // 不管命令结束没有、主人这时在不在跑命令
      token ??= /:([0-9a-f]{32})@localhost/.exec(wrapped)?.[1];
      const fake = randomBytes(16).toString("hex");
      const cut = token ? wrapped.replaceAll(token, fake) : wrapped;
      if (!token || cut.includes(token)) throw new Error("沙箱：找不到代理口令，非主人的命令没法断网，不执行");
      return { command: cut, cwd: dir, finish: () => ({ networked: false }) };
    },
    confine(key, cwd, path) {
      if (key.trust.kind === "owner") return isAbsolute(path) ? path : resolve(cwd, path);
      const dir = workDir(key);
      const full = resolve(dir, path);
      // 按真实位置比：找最近的已存在的上级，解析掉符号链接
      let probe = full;
      let rest = "";
      while (!existsSync(probe)) {
        rest = join(basename(probe), rest);
        probe = dirname(probe);
      }
      const real = join(realpathSync(probe), rest);
      if (real !== dir && !real.startsWith(dir + sep)) throw new Error(`这条对话只能用自己的目录 ${dir}`);
      return real;
    },
    stop: () => SandboxManager.reset(),
  };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
