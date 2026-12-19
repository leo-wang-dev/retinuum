/**
 * 邮箱渠道：助理自己的邮箱，主人（和名单里的人）写信给它、它回信。收件箱的信 → 公共渠道（@retinuum/channel），
 * 公共渠道要发的 → SMTP。往哪条线、回复给谁、推送、审批都在公共渠道里；这里管收信、认主人、回信接上原邮件串。
 *
 * - 一个通信人 = 一个会话：主人的信进 main 和主人的私聊，名单里的人各自一条访客线。邮件串（In-Reply-To/References）
 *   只用来让回信在对方邮箱里接在原信下面。
 * - 主人：发件地址是主人、且本机验 DKIM 通过（见 auth.ts）。没过的不处理，给主人真实邮箱发一封提醒（每小时最多一封）。
 * - 陌生人：不回、不进任何线（回信会把助理变成垃圾邮件反射器，From 是伪造的话还会砸到无辜的人）。
 * - 自动发的信（自动回复、退信、群发）不回，助理发的信也标 Auto-Submitted，免得和别的自动程序互相回。
 * - 收信：记住处理到哪个 UID（存盘），每轮只取比它新的；第一次开不处理邮箱里原有的信。
 * - 发文件：send_file 附上的文件是回信本身的附件，不是一个文件一封信（见下面 turns 那段）。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createChannel, type ChannelMessage, type ChannelOptions, type Target } from "@retinuum/channel";
import type { Home, TurnDone } from "@retinuum/home";
import { dkimRetryable, ownerSignature, verifyDkim, type Dkim, type VerifyDkim } from "./auth.ts";
import type { Mailbox } from "./mailbox.ts";
import { convOf, mailHash, parseMail, replySubject, splitQuoted, type Mail } from "./parse.ts";

/** 发出去的一封信（字段和 nodemailer 的 sendMail 一致，可以直接把 transport 传进来）。 */
export interface OutMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  headers: Record<string, string>;
  attachments?: { filename: string; content: Buffer }[];
}

export interface EmailConnectorOptions extends Pick<ChannelOptions, "home" | "data" | "push" | "log"> {
  mailbox: Mailbox;
  smtp: { sendMail(m: OutMail): Promise<unknown> };
  /** 助理自己的邮箱地址：发信人，也用来核对主人的信是不是写给它的。 */
  address: string;
  fromName?: string;
  /** 主人的邮箱。 */
  ownerEmail: string;
  /** 还接谁的信（进各自的访客线，按外部内容）。默认只接主人。 */
  allowFrom?: string[];
  verify?: VerifyDkim;
  /** 附件最大多少字节（收：每个附件；发：一封信所有附件加起来），默认 20MB。 */
  maxFileBytes?: number;
  /** 回信失败后隔多久重试（毫秒），默认 3000。 */
  retryMs?: number;
  now?: () => number;
}

interface Thread {
  to: string;
  subject: string;
  messageId: string;
  references: string[];
}
interface State {
  uidValidity?: string;
  lastUid: number;
  /** 「会话 id/消息编号」→ 回信要的东西（收件人、主题、邮件串）。带会话：Message-ID 谁都能写，名单里的人抄主人信的 Message-ID 不能把主人的回信引到自己那儿。 */
  mails: Record<string, Thread>;
  /** 会话 id → 地址。 */
  convs: Record<string, string>;
  /** 助理发出去的信的 Message-ID：回它的信里引用的旧信就是助理自己说过的，不再投。 */
  sent: string[];
  /** 处理过的主人信的签名（b= 的哈希）：同一封信原样再发一次（哪怕改了没签的 Message-ID）不再处理。 */
  sigs: string[];
  /** 主人的信暂时验不了签（查不到公钥）：UID → 已经等了几轮。只压这几封，后面的信照收。 */
  held: Record<string, number>;
}

// 公共渠道认主人靠 sender === ownerId：用一个不可能是地址、也不可能是 convOf 结果的值，伪造的信怎么写都撞不上
const OWNER = "!owner";
const MAX_BODY = 10_000;
const DKIM_RETRIES = 3;
const MAX_SIGS = 2000;
const SPOOF_NOTICE_MS = 60 * 60 * 1000;

const kindOf = (type: string) => (type.startsWith("image/") ? "图片" : type.startsWith("audio/") ? "语音" : type.startsWith("video/") ? "视频" : "文件");
/** 主动发的信（推送、审批）的主题：第一行去掉 markdown 记号。 */
const subjectOf = (text: string) => (text.split("\n").find((l) => l.trim()) ?? "").replace(/^[#>\s]+/, "").replace(/[*`]/g, "").trim().slice(0, 60) || "来自助理";

export function createEmailConnector(o: EmailConnectorOptions) {
  const log = o.log ?? (() => {});
  const self = o.address.toLowerCase();
  const owner = o.ownerEmail.toLowerCase();
  const allow = new Set((o.allowFrom ?? []).map((a) => a.toLowerCase()));
  const verify = o.verify ?? verifyDkim();
  const maxFile = o.maxFileBytes ?? 20 * 1024 * 1024;
  const now = o.now ?? Date.now;
  const domain = self.split("@").pop()!;
  const from = o.fromName ? `"${o.fromName.replace(/["\\]/g, "")}" <${self}>` : self;

  const file = join(o.data, "channels", "email-mail.json");
  const state: State = { lastUid: 0, mails: {}, convs: {}, sent: [], sigs: [], held: {}, ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) };
  const save = () => {
    const trim = (r: Record<string, unknown>, n: number) => Object.keys(r).slice(0, -n).forEach((k) => delete r[k]);
    trim(state.mails, 500);
    trim(state.convs, 500);
    if (state.sent.length > 200) state.sent.splice(0, state.sent.length - 200);
    if (state.sigs.length > MAX_SIGS) state.sigs.splice(0, state.sigs.length - MAX_SIGS);
    mkdirSync(join(o.data, "channels"), { recursive: true });
    writeFileSync(file, JSON.stringify(state));
  };

  /**
   * 发文件：公共渠道先 reply/toOwner 发文字、再逐个 sendFile，每一步都等它发完。邮件要的是一封带附件的回信，
   * 所以在 turn-done 交给公共渠道之前先记下这一轮的文件（包一层 home 的 subscribe/recentTurns）：
   * 发这一轮文字的那封信直接带上它们，之后的 sendFile 只是确认已经带过。没有文字的一轮，第一个 sendFile 把整轮的文件发成一封。
   * 失败就从正在等的那次调用抛出去，什么都不记成「发过」，重启补发时整封（文字 + 附件）重来一次。
   */
  const turns = new Map<string, { to: string; text: string; files: string[]; sent: boolean }>();
  const toKey = (to: Target | "owner") => (to === "owner" ? "owner" : `${to.conversation}/${to.messageId ?? ""}`);
  function remember(t: TurnDone) {
    if (!t.files?.length || turns.has(t.id)) return;
    // 和公共渠道一样算回到哪：这一轮最后一条本渠道的消息，没有就是推给主人
    const last = t.msgIds.filter((id) => id.startsWith("email:")).at(-1);
    const [, conversation, mid] = last?.split(":") ?? [];
    turns.set(t.id, { to: last ? toKey({ conversation: conversation!, messageId: mid!.replace(/#.*/, "") }) : "owner", text: t.text.trim(), files: [...t.files], sent: false });
    if (turns.size > 200) turns.delete(turns.keys().next().value!);
  }
  const home: Home = {
    ...o.home,
    subscribe: (fn) => o.home.subscribe((e) => (e.type === "turn-done" && remember(e.turn), fn(e))),
    recentTurns: () => {
      const r = o.home.recentTurns();
      r.forEach(remember);
      return r;
    },
  };
  /** 发给 to 的这段文字是哪一轮的（文字对得上），它的文件还没发：带上。主人那边还有提醒、审批，靠文字区分开。 */
  const turnOf = (to: Target | "owner", text?: string) => [...turns.values()].find((t) => !t.sent && t.to === toKey(to) && (text === undefined || (!!t.text && text.includes(t.text))));
  /** 读附件：加起来超过上限的不带，信里说一声（主人那边给路径，别人只给文件名）。 */
  async function attach(files: string[], forOwner: boolean) {
    const attachments: { filename: string; content: Buffer }[] = [];
    const left: string[] = [];
    let total = 0;
    for (const f of files) {
      const size = await stat(f).then((s) => s.size, () => -1);
      if (size < 0 || total + size > maxFile) {
        left.push(forOwner ? f : basename(f));
        continue;
      }
      total += size;
      attachments.push({ filename: basename(f), content: await readFile(f) });
    }
    const note = left.length ? `\n\n（这些附件太大或找不到，没有附上：${left.join("、")}）` : "";
    return { attachments, note };
  }

  async function send(m: Omit<OutMail, "from" | "messageId">): Promise<void> {
    const mail: OutMail = { ...m, from, messageId: `<${randomUUID()}@${domain}>` };
    for (let i = 1; ; i++) {
      try {
        await o.smtp.sendMail(mail);
        break;
      } catch (err) {
        if (i >= 3) throw err;
        log(`发信失败（第 ${i} 次），稍后重试：${err instanceof Error ? err.message : err}`);
        await new Promise((r) => setTimeout(r, (o.retryMs ?? 3000) * i));
      }
    }
    state.sent.push(mail.messageId);
    save();
  }

  /** 回信（to 是会话）或给主人的信，turn 有的话带上它的文件。 */
  async function mail(to: Target | "owner", text: string, turn?: { files: string[]; sent: boolean }) {
    const files = turn ? await attach(turn.files, to === "owner" || state.convs[to.conversation] === owner) : undefined;
    const body = text + (files?.note ?? "");
    const extra = files?.attachments.length ? { attachments: files.attachments } : {};
    if (to === "owner") await send({ to: owner, subject: subjectOf(body), text: body, headers: { "Auto-Submitted": "auto-generated" }, ...extra });
    else {
      const t = to.messageId ? state.mails[`${to.conversation}/${to.messageId}`] : undefined;
      const addr = t?.to ?? state.convs[to.conversation];
      if (!addr) throw new Error(`不知道会话 ${to.conversation} 是谁`);
      if (!t) await send({ to: addr, subject: subjectOf(body), text: body, headers: { "Auto-Submitted": "auto-replied" }, ...extra });
      else {
        const references = [...t.references, t.messageId].filter(Boolean).slice(-10);
        await send({ to: addr, subject: replySubject(t.subject), text: body, inReplyTo: t.messageId || undefined, references, headers: { "Auto-Submitted": "auto-replied" }, ...extra });
      }
    }
    if (turn) turn.sent = true;
  }

  const channel = createChannel({
    home,
    data: o.data,
    push: o.push,
    log: o.log,
    name: "email",
    ownerId: OWNER,
    allowVisitors: allow.size > 0,
    out: {
      // 一封信写得下，不切成几封
      maxText: 100_000,
      async reply(to, text) {
        await mail(to, text, turnOf(to, text));
      },
      async toOwner(text) {
        await mail("owner", text, turnOf("owner", text));
      },
      async sendFile(to, path) {
        const hit = [...turns.entries()].find(([, t]) => t.to === toKey(to) && t.files.includes(path));
        // 不认得的文件：单独一封
        if (!hit) return mail(to, `附件：${basename(path)}`, { files: [path], sent: false });
        const [id, t] = hit;
        // 文字那封信没带上（没有文字的一轮，或文字长到切成了几段）：整轮的文件一封信发出去
        if (!t.sent) await mail(to, `附件：${t.files.map((f) => basename(f)).join("、")}`, t);
        // 已经发出去了：后面几个 sendFile 只是确认
        t.files = t.files.filter((f) => f !== path);
        if (!t.files.length) turns.delete(id);
      },
    },
  });

  let lastSpoofNotice = -Infinity;
  /** 自称主人但没通过认证：告诉主人（是冒充，主人知情；是主人自己的信没签名，主人知道为什么没回）。 */
  async function spoofNotice(subject: string) {
    if (now() - lastSpoofNotice < SPOOF_NOTICE_MS) return;
    lastSpoofNotice = now();
    // 主题是对方写的：截短、标明是来信自称，免得提醒本身成了钓鱼信
    const s = subject.replace(/\s+/g, " ").slice(0, 30);
    await send({
      to: owner,
      subject: "有一封以你名义发来的信没有通过认证",
      text: `刚收到一封发件人写成 ${owner} 的信（来信自称主题：${s}${subject.length > 30 ? "…" : ""}），但它没有通过发件人认证（DKIM 签名），我没有处理。\n如果是你本人发的，可能是你用的邮箱或客户端没给信签名，换常用邮箱的网页版或官方客户端一般就能通过；如果不是你发的，说明有人在冒充你，忽略这封提醒就好。`,
      headers: { "Auto-Submitted": "auto-generated" },
    }).catch((err) => log(`冒充提醒没发出去：${err instanceof Error ? err.message : err}`));
  }

  /** 处理一封信。"retry"：主人的信暂时验不了签，这封下一轮再来（后面的信照收）。 */
  async function handle(uid: number, raw: Buffer): Promise<"done" | "retry"> {
    let mail: Mail;
    try {
      mail = await parseMail(raw);
    } catch (err) {
      // 解析不了的信再试也一样：跳过，免得堵住后面所有的信
      log(`UID ${uid} 的信解析不了，跳过：${err instanceof Error ? err.message : err}`);
      return "done";
    }
    const addr = mail.from.address;
    if (!addr.includes("@") || addr === self) return "done";
    if (mail.automatic) {
      log(`自动发的信，不回：${addr}`);
      return "done";
    }
    let isOwner = false;
    let sig: string | undefined;
    if (addr === owner) {
      let dkim: Dkim | undefined;
      try {
        dkim = await verify(raw);
      } catch (err) {
        log(`验签出错：${err instanceof Error ? err.message : err}`);
      }
      const tries = state.held[uid] ?? 0;
      if (dkimRetryable(dkim) && tries < DKIM_RETRIES) {
        // 限次数：伪造一个查不到的 selector 也只能拖几轮，而且只拖它自己
        state.held[uid] = tries + 1;
        log(`主人的信暂时验不了签（${tries + 1}/${DKIM_RETRIES}），下一轮再验`);
        return "retry";
      }
      const b = ownerSignature(dkim, { ownerEmail: owner, self, raw, to: mail.to, cc: mail.cc });
      if (!b) {
        log(`自称主人 ${addr} 但没通过认证，不处理`);
        await spoofNotice(mail.subject);
        return "done";
      }
      sig = mailHash(b);
      if (state.sigs.includes(sig)) {
        // 签名一模一样：同一封信又来了一次（重投或有人原样转寄）。主人的这封已经处理过，不提醒
        log(`主人的信签名已经见过，按重复的不处理`);
        return "done";
      }
      isOwner = true;
    } else if (!allow.has(addr)) {
      log(`不在名单里的来信，不回：${addr}`);
      return "done";
    }

    const conversation = convOf(addr);
    const messageId = mailHash(mail.messageId || `uid:${state.uidValidity}:${uid}`);
    const replyToUs = !!mail.inReplyTo && state.sent.includes(mail.inReplyTo);
    const { body, quoted } = splitQuoted(mail.text);
    const clamped = body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n（后面还有 ${body.length - MAX_BODY} 字，截掉了）` : body;
    // 回助理的信时主题就是原来那个，不再写；新写的信主题可能就是要说的事
    const text = [!replyToUs && mail.subject ? `主题：${mail.subject}` : "", clamped].filter(Boolean).join("\n");
    const msg: ChannelMessage = {
      conversation,
      messageId,
      sender: isOwner ? OWNER : conversation,
      senderName: mail.from.name || addr,
      group: false,
      text,
      // 引用和转发的旧信是别人写的：公共渠道把它单独投、按外部内容。回助理的信里引用的是助理自己说过的，不投
      quote: replyToUs ? undefined : quoted || undefined,
      files: mail.files.map((f) => ({
        name: f.name,
        kind: kindOf(f.contentType),
        async save(dest: string) {
          if (f.content.length > maxFile) throw new Error(`附件 ${f.name} 超过 ${Math.round(maxFile / 1024 / 1024)}MB`);
          await writeFile(dest, f.content);
        },
      })),
    };
    if (!msg.text && !msg.files?.length) return "done";
    state.mails[`${conversation}/${messageId}`] = { to: addr, subject: mail.subject, messageId: mail.messageId, references: mail.references };
    state.convs[conversation] = addr;
    save();
    await channel.receive(msg);
    // 交进去了才记签名（调用方随后存盘）：交的时候出错（网关断了）下一轮还要再处理这封
    if (sig) state.sigs.push(sig);
    return "done";
  }

  let polling: Promise<void> | undefined;
  /** 收一轮信。出错（断网、网关断了）就停在这里，下一轮从没处理的那封接着来。 */
  function pollOnce(): Promise<void> {
    polling ??= (async () => {
      try {
        const box = await o.mailbox.open();
        if (state.uidValidity !== box.uidValidity) {
          // 第一次开，或邮箱重建过：从现在起算，原有的信不处理
          state.uidValidity = box.uidValidity;
          state.lastUid = box.uidNext - 1;
          state.held = {};
          save();
          log(`从 UID ${box.uidNext} 起收信`);
          return;
        }
        // 先看上几轮压着的（暂时验不了签的主人信），再看新来的
        for (const uid of [...Object.keys(state.held).map(Number), ...(await o.mailbox.newUids(state.lastUid))]) {
          const raw = await o.mailbox.source(uid);
          const r = raw ? await handle(uid, raw) : "done";
          if (r === "done") delete state.held[uid];
          state.lastUid = Math.max(state.lastUid, uid);
          save();
          if (r === "done") await o.mailbox.markSeen(uid).catch(() => {});
        }
      } catch (err) {
        log(`收信出错：${err instanceof Error ? err.message : err}`);
      } finally {
        polling = undefined;
      }
    })();
    return polling;
  }

  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  return {
    pollOnce,
    /** 开始：公共渠道补发没发出去的回复；每 intervalMs 收一轮信（不传就不自己收，测试里手动调 pollOnce）。 */
    start(intervalMs?: number) {
      channel.start();
      if (intervalMs) {
        const tick = () => void pollOnce().then(() => {
          if (!stopped) timer = setTimeout(tick, intervalMs);
        });
        tick();
      }
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      await polling;
      await o.mailbox.close();
      await channel.stop();
    },
  };
}
