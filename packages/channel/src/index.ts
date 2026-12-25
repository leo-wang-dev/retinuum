/**
 * 渠道的公共部分：各渠道（飞书、钉钉、企微、邮箱……）只管把消息收进来、把文字发出去，
 * 往哪条线、回复给谁、推什么给主人、审批怎么批，都在这里。接的是 Home（本进程的，或经网关连上的）。
 *
 * 往哪条线：
 * - 主人私聊 → main 和主人的私聊（和终端是同一条线）；来源 owner。
 * - 别人私聊 → 默认不接（回一句只服务主人）；allowVisitors 时进这个人的访客线，来源 channel、按外部内容。
 * - 群里 @ 机器人 → 这个群的线（默认归 main，groups 可指定分身）；不是主人说的来源 channel、按外部内容。
 *   没 @ 的群消息先攒着（每个群最多 20 条），下次有人 @ 时作为前情单独投一件。
 * - 被引用的消息单独投一件、按外部内容（不算进主人的原话）。
 *
 * 回复发到哪：消息编号写成 <渠道>:<会话>:<消息>，Home 每轮结束给出这一轮收到了哪些消息和最终回复（turn-done），
 * 渠道据此回到这一轮最后一条本渠道的消息。不在内存里记：网关或渠道重启后，没发出去的回复据 recentTurns 补发，
 * 发过的记在 <data>/channels/<渠道>.json。
 * - 这一轮没有任何渠道来的消息、但有定时任务或别的分身来信 → 推到主人私聊（push 的渠道才推；同时开几个渠道时只让一个推）。
 * - 只有主人在终端说的话 → 不推。
 *
 * 审批（push 的渠道）：发到主人私聊，带编号；有卡片按钮的渠道用按钮，都能回 `y 3` / `a 3` / `n 3`（编号必须带：
 * 单回一个 y 可能是在回答模型的「要继续吗」）。编号由 Home 统一编、存盘，终端和各渠道是同一个号。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readJsonFile, threadWorkDir, writeJsonFile, type ApprovalChoice, type ThreadKey } from "@retinuum/core";
import { isProactive, type Approval, type Home, type HomeEvent, type TurnDone } from "@retinuum/home";

/** 渠道收到的一条消息（已经解析成文字）。 */
export interface ChannelMessage {
  /** 会话 id（群或私聊）；只能是字母数字和 _-.@，否则不处理。 */
  conversation: string;
  messageId: string;
  sender: string;
  senderName?: string;
  group: boolean;
  /** 群名（平台给了才有）。群成员可以改，按外部内容：只放进别人的话和前情里，不放进主人的话。 */
  groupName?: string;
  /** 群里是否 @ 了机器人。 */
  mentioned?: boolean;
  text: string;
  /** 被引用的那条消息的文字。 */
  quote?: string;
  /** 附件：渠道给出下载办法，这里决定存哪（这条线的工作目录下的 files/）。
   *  下载完才知道真实文件名的（企微）：save 返回它，文件改用这个名字。 */
  files?: { name: string; kind: "图片" | "文件" | "语音" | "视频"; save(dest: string): Promise<void | string> }[];
}

/** 回到哪：会话 +（可选）回复哪条消息。 */
export interface Target {
  conversation: string;
  messageId?: string;
  /** 群里提问的人（渠道给的 sender）：钉钉回复时 @ 他。记在消息编号里，重启后补发也有。 */
  sender?: string;
}

/** 各渠道要提供的：怎么发。 */
export interface ChannelOutbound {
  /** 在会话里回一段文字（已按 maxText 切好）。回复不了那条消息时渠道自己退回在会话里新发。 */
  reply(to: Target, text: string): Promise<void>;
  /** 发到主人私聊。 */
  toOwner(text: string): Promise<void>;
  /** 一段最多多少字，默认 4000。 */
  maxText?: number;
  /** 有卡片按钮的渠道：发审批卡，返回以后改卡用的编号。按钮回来时调 channel.answer(n, choice, 谁点的)。 */
  approvalCard?(a: Approval, howToAnswer: string): Promise<string | undefined>;
  /** 审批答完了，把卡改成结果。 */
  approvalDone?(handle: string, a: Pick<Approval, "n">, result: string): Promise<void>;
  /** 发一个文件（send_file 附上的，随这一轮的回复发出）。to 是 "owner" 时发到主人私聊。没有的渠道：回复里说明发不了。 */
  sendFile?(to: Target | "owner", path: string): Promise<void>;
  /** 收到要处理的消息时给个「在处理」的提示（飞书点表情、钉钉/企微的输入中……）。 */
  working?(to: Target): Promise<void>;
  /** 这一轮结束了、没有文字也没有文件要发（企微据此收掉「正在处理」的气泡）。 */
  noReply?(to: Target): Promise<void>;
}

export interface ChannelOptions {
  home: Home;
  /** 渠道名：feishu、dingtalk……（只能字母数字）。 */
  name: string;
  /** 数据目录：附件存到线的工作目录下，发过的回复记在 channels/<name>.json。 */
  data: string;
  out: ChannelOutbound;
  /** 主人在这个渠道的 id。没设时私聊只回一句怎么设。 */
  ownerId?: string;
  /** 没设主人时回给私聊的人的话（告诉他怎么设，比如「把 FEISHU_OWNER_OPEN_ID 设成 …」）。 */
  ownerHint?: (sender: string) => string;
  /** 群 → 分身；没列的群归 main。 */
  groups?: Record<string, string>;
  /** 只接 groups 里列了的群（默认任何把机器人拉进去的群都接）。 */
  listedGroupsOnly?: boolean;
  /** 群里只在被 @ 时回，默认 true。 */
  requireMention?: boolean;
  /** 接不接陌生人私聊，默认不接。 */
  allowVisitors?: boolean;
  /** 主人私聊的推送、提醒、审批走不走这个渠道，默认走。同时开几个渠道时只让一个推。 */
  push?: boolean;
  log?: (s: string) => void;
}

const BUFFER_LINES = 20;
const ID = /^[\w.@-]{1,128}$/;
const keyStr = (k: ThreadKey) => `${k.persona}/${k.thread}`;
export const CHOICE_TEXT: Record<ApprovalChoice, string> = { once: "已允许这一次", always: "已允许，以后都不再问", deny: "已拒绝", expired: "超时没回，按拒绝处理", aborted: "这一轮被中断了" };
export const STOP_TEXT: Partial<Record<TurnDone["stop"], string>> = {
  budget: "今天的预算用完了，这件事没做完。",
  error: "出错了，这件事没做完。",
  max_steps: "步数到上限了，这件事没做完。",
  loop_detected: "原地打转了，先停下。",
  context_full: "对话太长了，这件事没做完。",
};

/**
 * 消息里的附件行「[图片 名字，已存到 路径]」：名字是发文件的人定的，去掉方括号、逗号、斜杠、换行和不可见字符、限长，
 * 不然一个叫「x，已存到 /别的/文件」的文件能让分身去读别的文件（这一行算在发消息的人的话里）。
 */
export function attachmentLine(kind: string, name: string, dest: string): string {
  const shown = name.replace(/[[\]【】，,/\\\p{Cc}\p{Cf}\u2028\u2029]/gu, "_").slice(0, 100) || "file";
  return `[${kind} ${shown}，已存到 ${dest}]`;
}

/** 长文按段切开；尽量在换行处切，不把 emoji 切成两半。 */
export function chunks(text: string, max = 4000): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.55) cut = max;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

/** 审批卡上的文字（有按钮的渠道也用它做正文）。 */
export function approvalText(a: Approval): string {
  const where = a.key.thread === "owner-dm" ? a.key.persona : `${a.key.persona} · ${a.key.thread}`;
  // 写文件的卡整段给主人看：写的可能是分身的做法（AGENT.md），会成为它长期的提示词
  const args = JSON.stringify(a.args, null, 2);
  const shown = a.name === "write" || a.name === "edit" ? args : args.length > 600 ? args.slice(0, 600) + "…" : args;
  return `**${a.name}**（${where}）\n\`\`\`\n${shown}\n\`\`\`\n原因：${a.reason}`;
}

const readText = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
};
const safeName = (s: string) => s.replace(/[^\w.\u4e00-\u9fff-]/g, "_").replace(/^\.+/, "_").slice(0, 80) || "file";
// 别人的名字和话里冒充主人的标记去掉（主人说的话单独投、不包外部标记）
const unOwner = (s: string) => s.replace(/[\u200b-\u200f\u2060\ufeff]/g, "").replace(/[（(【\[]\s*主\s*人\s*[）)】\]]/g, "");
// 群名：一行、不带方括号、不冒充主人、不超过 40 字
const cleanGroupName = (s: string) => unOwner(s).replace(/[\s\[\]]+/g, " ").trim().slice(0, 40);

export function createChannel(o: ChannelOptions) {
  const { home, out, name } = o;
  if (!/^[a-z0-9]+$/.test(name)) throw new Error(`渠道名只能是小写字母和数字：${name}`);
  const log = o.log ?? (() => {});
  // RETINUUM_PUSH=<渠道名>：同时开几个渠道时只让这一个推（不设就都推）
  const push = (o.push ?? true) && (!process.env.RETINUUM_PUSH || process.env.RETINUUM_PUSH === name);
  const requireMention = o.requireMention ?? true;
  const max = out.maxText ?? 4000;
  const buffers = new Map<string, string[]>();
  const chains = new Map<string, Promise<unknown>>();
  const storeFile = join(o.data, "channels", `${name}.json`);
  // 第一次开这个渠道：建渠道这一刻已有的轮不补发（之后、start 之前做完的照常发）
  const before = existsSync(storeFile) ? undefined : home.recentTurns().map((t) => t.id);
  // cards：审批编号 → 卡（handle 空 = 还在发）
  const store: { delivered: string[]; cards: Record<string, { handle: string; key: string; seq: number }> } = readJsonFile(storeFile, () => ({ delivered: [], cards: {} }), (s) => log(s));
  const sending = new Set<string>();
  const save = () => {
    try {
      // 只留 Home 还会再给的（最近的轮 + 欠着的推送）：按条数截会把 Home 还留着的推送截掉，重启后重发
      if (store.delivered.length > 1000) {
        const live = new Set(home.recentTurns().map((t) => t.id));
        store.delivered = store.delivered.filter((id) => live.has(id));
      }
      writeJsonFile(storeFile, store);
    } catch (err) {
      log(`渠道记录没存上：${err instanceof Error ? err.message : err}`);
    }
  };

  /** 同一条线的发送排队，保证先后。结果：发出去了没有。 */
  // 报给网关的状态（经网关连的才收得到；凭证不在里面）
  const status = { channel: name, push, owner: !!o.ownerId };
  const serial = (k: string, job: () => Promise<unknown>): Promise<boolean> => {
    const next = (chains.get(k) ?? Promise.resolve(true)).then(job).then(
      () => true,
      (err) => {
        const error = `发送出错：${err instanceof Error ? err.message : err}`;
        log(error);
        home.channelStatus?.({ ...status, error }); // 控制台「渠道」页看得到最近一次出错
        return false;
      },
    );
    chains.set(k, next);
    void next.then(() => chains.get(k) === next && chains.delete(k)); // 排空了就不留着
    return next;
  };
  const replyAll = async (to: Target, text: string) => {
    for (const [i, p] of chunks(text, max).entries()) await out.reply(i === 0 ? to : { conversation: to.conversation }, p);
  };
  const ownerAll = async (text: string) => {
    for (const p of chunks(text, max)) await out.toOwner(p);
  };
  // 群消息的编号带上提问的人：回复（含重启后补发）知道该 @ 谁
  const msgIdOf = (m: Pick<ChannelMessage, "conversation" | "messageId" | "group" | "sender">) => `${name}:${m.conversation}:${m.messageId}${m.group && ID.test(m.sender) ? `:${m.sender}` : ""}`;

  async function saveFiles(key: ThreadKey, m: ChannelMessage): Promise<string[]> {
    const lines: string[] = [];
    for (const [i, f] of (m.files ?? []).entries()) {
      const base = threadWorkDir(join(o.data, "work"), key);
      const dir = join(base, "files");
      const prefix = `${safeName(m.messageId)}-${i}-`;
      let dest = join(dir, prefix + safeName(f.name));
      let shown = f.name;
      try {
        mkdirSync(dir, { recursive: true });
        // files/ 在这条线能写的地方：被换成指向别处的链接时不写（否则附件能写到工作目录外面）
        if (realpathSync(dir) !== join(realpathSync(base), "files")) throw new Error("附件目录不对");
        // 同一条消息又推了一次：文件已经在了，不再下。改过名的看记下的真实文件名（重启后重放时下载链接多半已过期）
        const mark = join(dir, `.${prefix}name`);
        const renamed = existsSync(dest) ? undefined : readText(mark);
        const real = existsSync(dest) ? undefined : renamed && existsSync(join(dir, prefix + safeName(renamed))) ? renamed : await f.save(dest);
        if (typeof real === "string" && real && safeName(real) !== safeName(f.name)) {
          // 下载完才知道的真实文件名：改名（同一条又推了一次、已经有改好名的，就用它）
          const named = join(dir, prefix + safeName(real));
          if (existsSync(named)) rmSync(dest, { force: true });
          else renameSync(dest, named);
          dest = named;
          shown = real;
          try {
            writeFileSync(mark, real);
          } catch {} // 没记上：重放时再下一次
        }
        lines.push(attachmentLine(f.kind, shown, dest));
      } catch (err) {
        log(`附件没下载下来：${err instanceof Error ? err.message : err}`);
        lines.push(`[${f.kind} ${f.name}（没下载下来）]`);
      }
    }
    return lines;
  }

  async function deliverTo(key: ThreadKey, m: ChannelMessage, text: string, opts: { owner: boolean; withBacklog?: boolean }) {
    const files = await saveFiles(key, m);
    const body = [text, ...files].filter(Boolean).join("\n") || (m.quote ? "[只引用了一条消息，没写别的]" : "");
    if (!body) return;
    const msgId = msgIdOf(m);
    if (m.quote) await home.send(key, `被引用的消息：${m.quote.slice(0, 1000)}`, { source: "channel", external: true, msgId: `${msgId}#quote` });
    // 带着引用或前情时不插进正在跑的一轮（插进去的只有主人的话，引用会落到下一轮，回两遍），和它们一起排到下一轮
    const mode = m.quote || opts.withBacklog ? ("followUp" as const) : undefined;
    const accepted = await home.send(key, body, opts.owner ? { source: "owner", msgId, mode } : { source: "channel", external: true, msgId, mode });
    if (accepted && out.working) void out.working({ conversation: m.conversation, messageId: m.messageId }).catch(() => {});
  }

  /** 渠道收到一条消息。 */
  async function receive(m: ChannelMessage): Promise<void> {
    if (!ID.test(m.conversation) || !ID.test(m.messageId)) return;
    const isOwner = !!o.ownerId && m.sender === o.ownerId;
    const who = isOwner ? m.senderName ?? "主人" : unOwner(m.senderName ?? m.sender.slice(-6));
    const to = { conversation: m.conversation, messageId: m.messageId };

    if (!m.group) {
      if (!o.ownerId) {
        log(`还没设主人：给机器人发私聊的人 id 是 ${m.sender}`);
        await out.reply(to, o.ownerHint?.(m.sender) ?? `还没设置主人。是你的话，把主人 id 设成 ${m.sender} 后重启。`);
        return;
      }
      if (isOwner) {
        if (push && (await textApproval(m.text, to))) return;
        await deliverTo(home.ownerDm("main"), m, m.text, { owner: true });
        return;
      }
      if (!o.allowVisitors || !ID.test(m.sender)) {
        await out.reply(to, "我是私人助理，只服务我的主人。");
        return;
      }
      // 访客线 <渠道>-dm-…，群线 <渠道>-g-…：两种 id 撞不上
      const key: ThreadKey = { persona: "main", thread: `${name}-dm-${m.sender}`, trust: { kind: "visitor", id: `${name}:${m.sender}` } };
      await deliverTo(key, m, `[${who}] ${unOwner(m.text)}`, { owner: false });
      return;
    }

    if (o.listedGroupsOnly && !o.groups?.[m.conversation]) return;
    const persona = o.groups?.[m.conversation] ?? "main";
    const where = m.groupName && cleanGroupName(m.groupName) ? ` · ${cleanGroupName(m.groupName)}` : "";
    if (requireMention && !m.mentioned) {
      const b = buffers.get(m.conversation) ?? [];
      buffers.delete(m.conversation); // 重新放到最后：最久没动静的群先被挤掉
      if (buffers.size >= 500) buffers.delete(buffers.keys().next().value!);
      const files = (m.files ?? []).map((f) => `[${f.kind} ${f.name}]`).join(" "); // 没 @ 的不下载附件，只记有过
      const line = `${isOwner ? m.text : unOwner(m.text)}${files ? " " + files : ""}`;
      b.push(`[${who}${isOwner ? "（主人）" : where}] ${line.length > 1000 ? line.slice(0, 1000) + "…" : line}`);
      if (b.length > BUFFER_LINES) b.shift();
      buffers.set(m.conversation, b);
      return;
    }
    const key: ThreadKey = { persona, thread: `${name}-g-${m.conversation}`, trust: { kind: "group", id: `${name}:${m.conversation}` } };
    const before = buffers.get(m.conversation) ?? [];
    buffers.delete(m.conversation);
    // 前情单独投一件（按外部内容），不和主人的话混在一起：压缩时主人原话只认 owner 来源
    if (before.length) await home.send(key, `群里之前的消息：\n${before.join("\n")}`, { source: "channel", external: true, msgId: `${msgIdOf(m)}#before` });
    await deliverTo(key, m, isOwner ? `[${who}（主人）] ${m.text}` : `[${who}${where}] ${unOwner(m.text)}`, { owner: isOwner, withBacklog: before.length > 0 });
  }

  /** 主人私聊里回 y 3 / a 3 / n 3：批第 3 张卡。是的话返回 true（这句不再当成对 main 说的话）。 */
  async function textApproval(text: string, to: Target): Promise<boolean> {
    const m = /^([yan])\s*#?(\d+)$/i.exec(text.trim());
    if (!m) return false;
    const choice = ({ y: "once", a: "always", n: "deny" } as const)[m[1]!.toLowerCase() as "y" | "a" | "n"];
    const r = await answer(Number(m[2]), choice, o.ownerId!);
    await out.reply(to, r.text);
    return true;
  }

  /** 答第 n 张审批卡（卡片按钮或文字）。只有主人能批。结果以网关为准（过期了、别处先答了都如实说）。 */
  async function answer(n: number, choice: "once" | "always" | "deny", by: string): Promise<{ ok: boolean; text: string }> {
    if (!o.ownerId || by !== o.ownerId) return { ok: false, text: "只有主人能批" };
    const a = home.pending().find((x) => x.n === n);
    if (!a) return { ok: false, text: `没有在等的 #${n}（可能已经处理过了）` };
    const r = await home.answerAsync(a.key, a.seq, choice).catch(() => undefined);
    if (!r) return { ok: false, text: `#${n} 没答上：和网关的连接断了，稍后再试` };
    return r.ok ? { ok: true, text: CHOICE_TEXT[choice] } : { ok: false, text: `#${n} 已经处理过了${r.was ? `（${CHOICE_TEXT[r.was]}）` : ""}` };
  }

  function sendApproval(a: Approval) {
    if (!push || !o.ownerId || store.cards[a.n] !== undefined) return;
    store.cards[a.n] = { handle: "", key: keyStr(a.key), seq: a.seq };
    save();
    const how = `回 y ${a.n}（这次允许）/ a ${a.n}（以后都允许）/ n ${a.n}（拒绝）`;
    void serial("approvals", async () => {
      const handle = out.approvalCard ? await out.approvalCard(a, how) : (await ownerAll(`需要你确认 #${a.n}\n${approvalText(a)}\n${how}`), undefined);
      if (!handle) return;
      const c = store.cards[a.n];
      if (c) {
        c.handle = handle;
        save();
      } else if (out.approvalDone) await out.approvalDone(handle, a, "已经处理过了"); // 卡还没发完就答了
    }).then((ok) => {
      // 卡没发出去：去掉记录，渠道重启时还在等的话再发
      if (!ok && store.cards[a.n]?.handle === "") {
        delete store.cards[a.n];
        save();
      }
    });
  }

  function approvalDone(n: number, result: string) {
    const c = store.cards[n];
    if (c === undefined) return;
    delete store.cards[n];
    save();
    if (c.handle && out.approvalDone) void serial("approvals", () => out.approvalDone!(c.handle, { n }, result));
  }

  function deliver(t: TurnDone) {
    if (store.delivered.includes(t.id) || sending.has(t.id)) return;
    // 发出去了才记「发过」：没发出去（断网、平台拒）或发到一半进程退了，渠道重启时再发（宁可重一次，不丢）
    const done = (ok: boolean) => {
      sending.delete(t.id);
      if (!ok) return log(`这一轮的回复没发出去，渠道重启时再发：${t.id}`);
      store.delivered.push(t.id);
      save();
    };
    const files = t.files ?? [];
    // 渠道发不了文件：回复里说一声（主人那边给出路径，在这台机器上能找到；别人只说文件名）
    const forOwner = t.key.trust.kind === "owner";
    const noFiles = !out.sendFile && files.length ? `\n\n（附件这个渠道发不了：${files.map((f) => (forOwner ? f : basename(f))).join("、")}）` : "";
    const text = (t.text || (files.length ? "" : STOP_TEXT[t.stop] ?? "")) + noFiles;
    const sendAll = async (to: Target | "owner", body: string) => {
      if (body.trim()) await (to === "owner" ? ownerAll(body) : replyAll(to, body));
      if (!out.sendFile) return;
      // 文字已经发出去了：某个文件发不了（太大、平台拒、超时）只说一声，不算整轮没发出去（否则重启时连文字一起重发）
      const failed: string[] = [];
      for (const f of files)
        await Promise.resolve()
          .then(() => {
            // send_file 记下的是当时的真实路径：发的时候（可能是重启后补发）再看一遍，被换成链接、换成目录的不发
            // （否则同一轮里的命令能把它换成指向私钥的链接，渠道进程在沙箱外面照着发）
            if (realpathSync(f) !== f || !lstatSync(f).isFile()) throw new Error("文件在 send_file 之后被换过");
            return out.sendFile!(to, f);
          })
          .catch((err) => {
          log(`文件没发出去 ${f}：${err instanceof Error ? err.message : err}`);
          failed.push(basename(f));
        });
      if (failed.length) await (to === "owner" ? ownerAll : (b: string) => replyAll(to, b))(`（文件没发出去：${failed.join("、")}）`).catch(() => {});
    };
    sending.add(t.id);
    const ours = t.msgIds.filter((id) => id.startsWith(`${name}:`));
    const last = ours.at(-1);
    if (last) {
      const [, conversation, mid, sender] = last.replace(/#.*/, "").split(":");
      const to: Target = { conversation: conversation!, messageId: mid!, ...(sender ? { sender } : {}) };
      // 没有文字也没有文件：告诉渠道这一轮结束了（企微收气泡）
      void serial(keyStr(t.key), () => (text.trim() || files.length ? sendAll(to, text.trim()) : out.noReply?.(to) ?? Promise.resolve())).then(done);
      return;
    }
    // 主人私聊里，没人说话、是定时任务或别的分身来信引起的一轮：推到主人私聊。
    // 有主人或渠道里的人说话的一轮由说话的那边回（终端、别的渠道），这里不推（定时任务和分身来信也带 msgId，不能按 msgId 判断）
    if (push && o.ownerId && isProactive(t)) {
      const prefix = t.key.persona === "main" ? "" : `**[${t.key.persona}]** `;
      void serial(keyStr(t.key), () => sendAll("owner", t.text || noFiles.trim() ? prefix + (t.text + noFiles).trim() : "")).then(done);
      return;
    }
    done(true);
  }

  function onHome(e: HomeEvent) {
    if (e.type === "turn-done") deliver(e.turn);
    else if (e.type === "approval") sendApproval(e.approval);
    else if (e.type === "notice") {
      if (push && o.ownerId) void serial("notices", () => ownerAll(`[提醒] ${e.text}`));
    } else if (e.type === "event" && e.event.type === "approval/answered") {
      const ev = e.event;
      const k = keyStr(e.key);
      for (const [n, c] of Object.entries(store.cards)) if (c.key === k && c.seq === ev.requestSeq) approvalDone(Number(n), CHOICE_TEXT[ev.choice] ?? ev.choice);
    }
  }

  let unsub: (() => void) | undefined;
  return {
    receive,
    answer,
    /** 开始听一家子的事件：补发没发出去的回复、在等的审批补卡、答完的旧卡改掉。 */
    start() {
      home.channelStatus?.(status);
      unsub = home.subscribe(onHome);
      if (before && !existsSync(storeFile)) {
        store.delivered = before;
        save(); // 只有第一次：之后再 start（重连后补发）照常补
      }
      for (const t of home.recentTurns()) deliver(t);
      const pending = home.pending();
      for (const a of pending) sendApproval(a);
      const still = new Set(pending.map((a) => String(a.n)));
      // 重启前发的卡已经不在等了（答完了，或续跑时重新问、换了新编号）
      for (const n of Object.keys(store.cards)) if (!still.has(n)) approvalDone(Number(n), "这张已失效（还要确认的话会另发一张）");
    },
    async stop() {
      unsub?.();
      await Promise.all(chains.values());
    },
  };
}

export type Channel = ReturnType<typeof createChannel>;

/**
 * 推送式渠道（飞书长连接、钉钉 Stream、企微长连接）收到的消息：先落盘，再回平台「收到」，再交给网关。
 * 交接时网关正好断了（渠道随后退出、被守护进程拉起），下次 replay 再投；投过了的（交上去了、还没来得及记）
 * 由收件箱按消息编号去重，不会再跑一遍。存在 <data>/channels/<name>-inbound.json。
 * accept 在返回之前就写好了盘（同步写）：调用方先调它，再回平台。
 */
export function createInboundQueue<T>(o: { data: string; name: string; handle(raw: T): Promise<void>; log?: (s: string) => void; maxTries?: number; max?: number }) {
  const file = join(o.data, "channels", `${o.name}-inbound.json`);
  const log = o.log ?? (() => {});
  const store: { items: { id: string; raw: T; tries: number }[] } = readJsonFile(file, () => ({ items: [] }), log);
  const running = new Map<string, Promise<void>>();
  let replaying: Promise<void> | undefined;
  const save = () => {
    try {
      writeJsonFile(file, store);
    } catch (err) {
      log(`收到的消息没落上盘：${err instanceof Error ? err.message : err}`);
    }
  };
  const run = (id: string, raw: T): Promise<void> => {
    const p = Promise.resolve()
      .then(() => o.handle(raw))
      .then(() => {
        store.items = store.items.filter((x) => x.id !== id);
        save();
      })
      .finally(() => running.delete(id));
    running.set(id, p);
    return p;
  };
  /** 按收到的顺序再投一遍；见 replay。 */
  const replayAll = async () => {
    for (const x of [...store.items]) {
      // 放到这条时它可能已经被平台重推、现场做完了（不在队里了），或正在做
      if (!store.items.includes(x) || running.has(x.id)) continue;
      if (++x.tries > (o.maxTries ?? 3)) {
        log(`这条消息重放 ${x.tries - 1} 次都没交上去，丢掉：${x.id}`);
        store.items = store.items.filter((y) => y !== x);
        save();
        continue;
      }
      save();
      await run(x.id, x.raw).catch((err) => log(`重放的消息没交上去：${err instanceof Error ? err.message : err}`));
    }
  };
  return {
    accept(id: string, raw: T): Promise<void> {
      const busy = running.get(id);
      if (busy) return busy; // 平台重推的同一条，还在交接
      if (!store.items.some((x) => x.id === id)) {
        store.items.push({ id, raw, tries: 0 });
        if (store.items.length > (o.max ?? 200)) log(`收到的消息积压太多，丢掉最早的：${store.items.shift()!.id}`);
        save();
      }
      return run(id, raw);
    },
    /**
     * 渠道启动时：上次没交上去的再投一遍（按收到的顺序）。总是投不进去的，重放几次后丢掉。
     * 企微每次重连都会 replay：上一遍还没放完就用上一遍的，不并着放（并着放会乱序、同一条跑两遍）。
     */
    replay(): Promise<void> {
      return (replaying ??= replayAll().finally(() => (replaying = undefined)));
    },
  };
}

/** 卡片按钮回调要在几秒内回平台（飞书 3 秒、企微 5 秒）：网关这么久还没答，先回「处理中」。 */
export const CARD_ANSWER_MS = 2500;
/** p 在 ms 内有结果就给结果，否则给 undefined（p 照样在跑）。 */
export function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]).finally(() => clearTimeout(timer));
}

/**
 * 平台限流（429 / 限流错误码）后等多久再试：有 Retry-After（秒数或时间）就照它，没有就 base、2×base、4×base；
 * 最多 60 秒。第 tries 次已经是最后一次（试了 3 次）时返回 undefined：不再试。
 * 只用在「被拒了、肯定没发出去」的错误上：超时、断线时可能已经发出去了，重试会发两遍。
 */
export function rateLimitWait(tries: number, retryAfter?: string | null, baseMs = 1000): number | undefined {
  if (tries >= 3) return undefined;
  let ms = baseMs * 2 ** tries;
  if (retryAfter) {
    const n = Number(retryAfter);
    const at = Number.isFinite(n) ? n * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(at)) ms = Math.max(0, at);
  }
  return Math.min(ms, 60_000);
}
