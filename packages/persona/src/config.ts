import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeJsonFile } from "@retinuum/core";
import type { ToolDefinition, ToolOutput } from "@retinuum/loop";

/**
 * 分身各自的设置（主人在控制台定，personas/<id>/config.json）：能用哪些工具、每天最多花多少。
 * 没有文件 = 没有自己的限制（一家子合起来的预算照样管着）。分身自己不能改（见 guardPersonaConfig）。
 */
export interface PersonaConfig {
  /** 工具白名单：工具名、组名（group:fs 等）或 "*"。不填不限。 */
  tools?: string[];
  /** 这个分身每天最多花多少美元（在一家子合起来的上限之内）。不填只受一家子的上限。 */
  dailyUsd?: number;
}

export const configFile = (root: string, id: string) => join(root, id, "config.json");
const TOOL = /^(\*|group:[a-z]+|[a-z][a-z0-9_]{0,63})$/;

function check(c: Record<string, unknown>): PersonaConfig {
  const out: PersonaConfig = {};
  if (c.tools !== undefined && c.tools !== null) {
    if (!Array.isArray(c.tools) || !c.tools.every((t) => typeof t === "string" && TOOL.test(t))) throw new Error("工具清单要是工具名、group:组名 或 * 的列表");
    out.tools = [...new Set(c.tools as string[])];
  }
  if (c.dailyUsd !== undefined && c.dailyUsd !== null) {
    if (typeof c.dailyUsd !== "number" || !Number.isFinite(c.dailyUsd) || c.dailyUsd < 0) throw new Error("预算要是不小于 0 的数（美元）");
    out.dailyUsd = c.dailyUsd;
  }
  return out;
}

/** 读设置。文件坏了（不是合法 JSON、内容不对）按最严的算：不给工具（安全的方向错），预算回到一家子的。 */
export function readPersonaConfig(root: string, id: string): PersonaConfig {
  const file = configFile(root, id);
  if (!existsSync(file)) return {};
  try {
    return check(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return { tools: [] };
  }
}

/** 主人给这个分身定了自己的限制（工具清单或预算；文件坏了也算）。 */
export const hasLimits = (root: string, id: string) => Object.keys(readPersonaConfig(root, id)).length > 0;

/** 主人改设置：给了的字段覆盖，null 去掉。返回改完的。 */
export function writePersonaConfig(root: string, id: string, patch: { tools?: string[] | null; dailyUsd?: number | null }): PersonaConfig {
  const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)); // 没给的字段不动
  const next = check({ ...readPersonaConfig(root, id), ...given });
  mkdirSync(join(root, id), { recursive: true });
  writeJsonFile(configFile(root, id), next);
  return next;
}

/** 跟随符号链接后的真实路径；还不存在的部分接在最近的已存在的上级后面。 */
function realish(p: string): string {
  const rest: string[] = [];
  for (let cur = p; ; cur = dirname(cur)) {
    try {
      return resolve(realpathSync(cur), ...rest.reverse());
    } catch {
      if (dirname(cur) === cur) return p;
      rest.push(basename(cur));
    }
  }
}

/**
 * 分身不能用 write/edit 改任何分身的 config.json（安全和预算是代码的事，只有主人在控制台改）。直接拒绝，不走审批。
 * 大小写不同也算（macOS 的文件系统不分大小写）；经符号链接的目录也认得出。bash 改文件管不到（和技能保护一样）；
 * 开了沙箱时主人的命令写不了数据目录，非主人的命令看不到它。
 * 有自己限制的分身（主人给了工具清单或预算）在分身目录下只能写自己的目录：不然它写个 personas/<新 id>/AGENT.md
 * 就建出一个没有限制的分身，再用 send 托它办事（第 12–13 块评审 #3）。
 */
export function guardPersonaConfig(tools: ToolDefinition[], root: string): ToolDefinition[] {
  /** 分身目录下的哪一段（[分身 id, …]）；不在分身目录下返回 undefined。 */
  const under = (cwd: string, path: unknown) => {
    if (typeof path !== "string") return undefined;
    const rel = relative(realish(resolve(root)), realish(resolve(cwd, path)));
    const parts = rel.split(sep);
    return !isAbsolute(rel) && parts[0] !== ".." ? parts : undefined;
  };
  const refuse: ToolOutput = { content: [{ type: "text", text: "没有执行：分身的设置（config.json）只有主人能在控制台改" }], isError: true };
  const outside: ToolOutput = { content: [{ type: "text", text: "没有执行：主人给你定了工具或预算的限制，分身目录下只能写你自己的目录（不能建新分身、不能改别的分身）" }], isError: true };
  return tools.map((t) =>
    t.tool.name !== "write" && t.tool.name !== "edit"
      ? t
      : {
          ...t,
          execute: async (args: { path?: unknown }, ctx) => {
            const parts = under(ctx.cwd, args.path);
            if (parts?.length === 2 && parts[1]!.toLowerCase() === "config.json") return refuse;
            if (parts && parts[0]!.toLowerCase() !== ctx.key.persona && hasLimits(root, ctx.key.persona)) return outside;
            return t.execute(args, ctx);
          },
        },
  );
}
