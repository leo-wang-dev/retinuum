import {
  ArrowUp,
  ChevronRight,
  Cpu,
  Globe,
  KeyRound,
  Menu,
  Mic,
  PanelLeft,
  Plug,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Smartphone,
  SquarePen,
  Users,
  Wallet,
  X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Blob, type AvatarStyle } from "./Blob.tsx";
import { conversation, personas, spend, type Item, type Persona } from "./mock.ts";

const cx = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(" ");

// 样稿：#av=iris|orb|dots 切头像风格
const avatarStyle = ((/av=(\w+)/.exec(location.hash)?.[1] ?? "iris") as AvatarStyle);

function Avatar({ p, size = 36, busy }: { p: Pick<Persona, "id" | "hue">; size?: number; busy?: boolean }) {
  return <Blob id={p.id} hue={p.hue} size={size} mood={busy ? "thinking" : "idle"} variant={avatarStyle} />;
}

/** 样稿：三种头像并排给主人挑（#avatars） */
function Gallery() {
  const styles: [AvatarStyle, string, string][] = [
    ["iris", "虹膜", "一只会呼吸的眼睛：纹理慢慢转，瞳孔一缩一放、跟着鼠标，偶尔眨眼。呼应 Retinuum（视网膜）"],
    ["orb", "光球", "一团流动的彩色光，干活时转快、发亮"],
    ["dots", "点阵", "3×3 圆点此起彼伏地呼吸，干活时像波浪一样扫过去；抽象、没有脸"],
  ];
  return (
    <div className="mx-auto max-w-[980px] space-y-6 p-10">
      {styles.map(([v, name, note]) => (
        <a key={v} href={`#av=${v}`} onClick={() => setTimeout(() => location.reload())} className="block rounded-3xl border border-[var(--line)] p-6 transition hover:bg-[var(--surface)]">
          <div className="mb-1 text-[17px] font-semibold">{name}</div>
          <div className="mb-5 text-[13px] text-[var(--fg-2)]">{note}</div>
          <div className="flex items-end gap-8">
            <Blob id="main" hue={222} size={96} variant={v} />
            <Blob id="main" hue={222} size={96} variant={v} mood="thinking" />
            {personas.slice(1).map((p) => (
              <Blob key={p.id} id={p.id} hue={p.hue} size={44} variant={v} />
            ))}
          </div>
          <div className="mt-2 flex gap-8 text-[12px] text-[var(--fg-3)]">
            <span className="w-24 text-center">平时</span>
            <span className="w-24 text-center">在干活</span>
          </div>
        </a>
      ))}
    </div>
  );
}

function IconButton({ children, label, onClick }: { children: ReactNode; label: string; onClick?: () => void }) {
  return (
    <button aria-label={label} title={label} onClick={onClick} className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--fg-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--fg)]">
      {children}
    </button>
  );
}

function Sidebar({ active, onPick, onSettings }: { active: string; onPick: (id: string) => void; onSettings: () => void }) {
  return (
    <aside className="flex h-full w-[280px] shrink-0 flex-col border-r border-[var(--line)] bg-[var(--sidebar)]">
      <div className="flex items-center justify-end gap-1 px-3 pb-2 pt-3">
        <IconButton label="收起">
          <PanelLeft size={17} />
        </IconButton>
        <div className="flex-1" />
        <IconButton label="搜索">
          <Search size={17} />
        </IconButton>
        <IconButton label="新建分身">
          <SquarePen size={17} />
        </IconButton>
      </div>
      <nav className="flex-1 space-y-0.5 overflow-y-auto px-2">
        {personas.map((p) => (
          <button
            key={p.id}
            onClick={() => onPick(p.id)}
            className={cx("flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition", active === p.id ? "bg-[var(--surface-2)]" : "hover:bg-[var(--surface)]")}
          >
            <Avatar p={p} busy={p.busy} />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-[14px] font-medium">{p.name}</span>
                <span className="shrink-0 text-[11px] text-[var(--fg-3)]">{p.time}</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="truncate text-[12.5px] text-[var(--fg-2)]">{p.preview}</span>
                {p.unread ? <span className="ml-auto flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[11px] font-medium text-white">{p.unread}</span> : null}
              </div>
            </div>
          </button>
        ))}
      </nav>
      <div className="flex items-center gap-2 border-t border-[var(--line)] px-3 py-3">
        <button onClick={onSettings} className="flex flex-1 items-center gap-2 rounded-full border border-[var(--line)] bg-[var(--bg)] px-3.5 py-2 text-[13px] transition hover:bg-[var(--surface)]">
          <Plug size={15} className="text-[var(--fg-2)]" />
          连接渠道
        </button>
        <IconButton label="设置" onClick={onSettings}>
          <Settings size={17} />
        </IconButton>
      </div>
    </aside>
  );
}

/** 工具步骤：默认折成一行，点开看细节。 */
function Steps({ steps }: { steps: { label: string; detail: string }[] }) {
  const [open, setOpen] = useState(false);
  return (
    <button onClick={() => setOpen(!open)} className="mb-2 flex flex-col items-start gap-1 text-left text-[13px] text-[var(--fg-3)] hover:text-[var(--fg-2)]">
      <span className="flex items-center gap-1">
        <Globe size={13} />
        {steps.map((s) => s.label).join(" · ")}
        <ChevronRight size={13} className={cx("transition", open && "rotate-90")} />
      </span>
      {open && steps.map((s) => <span key={s.label} className="pl-5">{`${s.label}：${s.detail}`}</span>)}
    </button>
  );
}

/** 对话里的卡片（审批、存密钥、连渠道）：一件事一张卡，点了就办完。 */
function Card({ icon, title, sub, children, tone }: { icon: ReactNode; title: string; sub: string; children: ReactNode; tone?: "warn" }) {
  return (
    <div className={cx("w-full max-w-[420px] rounded-2xl border p-3", tone === "warn" ? "border-[var(--warn-line)] bg-[var(--warn-bg)]" : "border-[var(--line)] bg-[var(--surface)]")}>
      <div className="flex items-center gap-3 px-1 pb-3 pt-1">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--line)] bg-[var(--bg)] text-[var(--fg-2)]">{icon}</div>
        <div className="min-w-0">
          <div className="text-[14px] font-medium">{title}</div>
          <div className="text-[12.5px] text-[var(--fg-2)]">{sub}</div>
        </div>
      </div>
      {children}
    </div>
  );
}

const btn = "flex-1 rounded-xl px-3 py-2 text-[13.5px] font-medium transition";
const btnMain = `${btn} bg-[var(--fg)] text-[var(--bg)] hover:opacity-85`;
const btnSoft = `${btn} bg-[var(--bg)] border border-[var(--line)] hover:bg-[var(--surface-2)]`;

function Message({ item }: { item: Item }) {
  switch (item.kind) {
    case "user":
      return (
        <div className="flex justify-end">
          <div className="max-w-[78%] rounded-3xl bg-[var(--surface-2)] px-4 py-2.5 text-[15px] leading-relaxed">{item.text}</div>
        </div>
      );
    case "assistant":
      return (
        <div className="max-w-[640px]">
          {item.steps && <Steps steps={item.steps} />}
          <div className="md rounded-3xl bg-[var(--surface)] px-5 py-3.5">
            <Markdown remarkPlugins={[remarkGfm]}>{item.text}</Markdown>
          </div>
        </div>
      );
    case "approval":
      return (
        <Card tone="warn" icon={<ShieldCheck size={19} />} title={item.tool} sub={item.reason}>
          <div className="mb-3 rounded-xl border border-[var(--warn-line)] bg-[var(--bg)] px-3 py-2 text-[13.5px] leading-relaxed text-[var(--fg-2)]">{item.detail}</div>
          <div className="flex gap-2">
            <button className={btnMain}>这次可以</button>
            <button className={btnSoft}>以后都可以</button>
            <button className={btnSoft}>不行</button>
          </div>
        </Card>
      );
    case "vault":
      return (
        <Card icon={<KeyRound size={19} />} title={`安全存储 · ${item.name}`} sub={item.hint}>
          <button className={`${btnSoft} w-full`}>录入</button>
        </Card>
      );
    case "connector":
      return (
        <Card icon={<Plug size={19} />} title={item.name} sub={item.note}>
          <button className={`${btnSoft} w-full`}>连接</button>
        </Card>
      );
    case "running":
      return (
        <div className="flex justify-center">
          <div className="flex items-center gap-3 rounded-full border border-[var(--line)] bg-[var(--bg)] py-1.5 pl-4 pr-1.5 text-[13px] shadow-sm">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--accent)] opacity-60" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--accent)]" />
            </span>
            {item.label}
            <button className="rounded-full bg-[#fdecec] px-3 py-1 text-[12.5px] font-medium text-[#d64040] dark:bg-[#3a2020] dark:text-[#ff8a8a]">停止</button>
          </div>
        </div>
      );
  }
}

function Composer({ name }: { name: string }) {
  return (
    <div className="mx-auto w-full max-w-[760px] px-4 pb-5">
      <div className="flex items-end gap-2 rounded-[26px] border border-[var(--line)] bg-[var(--bg)] p-2 shadow-[0_2px_12px_rgba(0,0,0,0.05)]">
        <IconButton label="附件">
          <Plus size={19} />
        </IconButton>
        <textarea rows={1} placeholder={`给${name}发消息`} className="max-h-40 flex-1 resize-none bg-transparent py-1.5 text-[15px] outline-none placeholder:text-[var(--fg-3)]" />
        <IconButton label="语音">
          <Mic size={18} />
        </IconButton>
        <button aria-label="发送" className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--fg)] text-[var(--bg)]">
          <ArrowUp size={17} />
        </button>
      </div>
    </div>
  );
}

function Chat({ persona, onMenu }: { persona: Persona; onMenu: () => void }) {
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-4">
        <span className="md:hidden">
          <IconButton label="分身" onClick={onMenu}>
            <Menu size={19} />
          </IconButton>
        </span>
        <div className="flex-1" />
        <div className="flex items-center gap-2 rounded-full border border-[var(--line)] py-1 pl-1 pr-3 shadow-sm">
          <Avatar p={persona} size={26} busy={persona.busy} />
          <span className="text-[14px] font-medium">{persona.name}</span>
        </div>
        <div className="flex-1" />
        <span className="w-8 md:hidden" />
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[760px] flex-col gap-5 px-4 py-4">
          {persona.id === "main" ? (
            <>
              <div className="text-center text-[12px] text-[var(--fg-3)]">今天 22:28</div>
              {conversation.map((m, i) => (
                <Message key={i} item={m} />
              ))}
            </>
          ) : (
            <div className="flex flex-col items-center gap-4 pt-[18vh] text-center">
              <Avatar p={persona} size={96} />
              <div className="text-[22px] font-semibold tracking-tight">{persona.name}</div>
              <div className="max-w-[360px] text-[14px] text-[var(--fg-2)]">{persona.intro}</div>
            </div>
          )}
        </div>
      </div>
      <Composer name={persona.name} />
    </main>
  );
}

const sections = [
  { id: "personas", label: "分身", icon: Users },
  { id: "channels", label: "渠道", icon: Plug },
  { id: "vault", label: "密钥", icon: KeyRound },
  { id: "spend", label: "花费", icon: Wallet },
  { id: "devices", label: "设备", icon: Smartphone },
  { id: "model", label: "模型", icon: Cpu },
];

function Row({ title, sub, right }: { title: string; sub?: string; right: ReactNode }) {
  return (
    <div className="flex items-center gap-4 border-b border-[var(--line)] py-3.5 last:border-0">
      <div className="min-w-0 flex-1">
        <div className="text-[14px]">{title}</div>
        {sub && <div className="text-[12.5px] text-[var(--fg-2)]">{sub}</div>}
      </div>
      {right}
    </div>
  );
}

function SpendPanel() {
  const max = Math.max(...spend.week);
  const days = ["一", "二", "三", "四", "五", "六", "日"];
  return (
    <div>
      <div className="mb-1 text-[13px] text-[var(--fg-2)]">今天</div>
      <div className="mb-1 text-[28px] font-semibold tracking-tight">${spend.today.toFixed(2)}</div>
      <div className="mb-5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
        <div className="h-full rounded-full bg-[var(--fg)]" style={{ width: `${(spend.today / spend.daily) * 100}%` }} />
      </div>
      <div className="mb-6 text-[12.5px] text-[var(--fg-2)]">每天上限 ${spend.daily}，用完当天停</div>
      <div className="mb-2 text-[13px] text-[var(--fg-2)]">这周</div>
      <div className="flex h-28 items-end gap-3">
        {spend.week.map((v, i) => (
          <div key={i} className="flex flex-1 flex-col items-center gap-1.5">
            <div className={cx("w-full rounded-md", i === 6 ? "bg-[var(--fg)]" : "bg-[var(--surface-2)]")} style={{ height: `${(v / max) * 88}px` }} />
            <span className="text-[11px] text-[var(--fg-3)]">{days[i]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Settings_({ onClose, initial = "channels" }: { onClose: () => void; initial?: string }) {
  const [tab, setTab] = useState(initial);
  const toggle = (on: boolean) => <span className={cx("relative h-6 w-10 rounded-full transition", on ? "bg-[var(--fg)]" : "bg-[var(--surface-2)]")}><span className={cx("absolute top-0.5 h-5 w-5 rounded-full bg-[var(--bg)] shadow transition", on ? "left-[18px]" : "left-0.5")} /></span>;
  const status = (on: boolean, text: string) => (
    <span className="flex items-center gap-1.5 text-[12.5px] text-[var(--fg-2)]">
      <span className={cx("h-1.5 w-1.5 rounded-full", on ? "bg-emerald-500" : "bg-[var(--fg-3)]")} />
      {text}
    </span>
  );
  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]">
      <div className="flex h-[min(620px,92vh)] w-full max-w-[820px] overflow-hidden rounded-3xl border border-[var(--line)] bg-[var(--bg)] shadow-2xl">
        <div className="hidden w-[200px] shrink-0 flex-col gap-0.5 border-r border-[var(--line)] bg-[var(--sidebar)] p-3 sm:flex">
          <div className="px-2 pb-3 pt-1 text-[15px] font-semibold">设置</div>
          {sections.map((s) => (
            <button key={s.id} onClick={() => setTab(s.id)} className={cx("flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13.5px] transition", tab === s.id ? "bg-[var(--surface-2)] font-medium" : "text-[var(--fg-2)] hover:bg-[var(--surface)]")}>
              <s.icon size={16} />
              {s.label}
            </button>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-14 items-center justify-between border-b border-[var(--line)] px-6">
            <span className="text-[15px] font-semibold">{sections.find((s) => s.id === tab)?.label}</span>
            <IconButton label="关闭" onClick={onClose}>
              <X size={18} />
            </IconButton>
          </div>
          <div className="flex-1 overflow-y-auto px-6 py-2">
            {tab === "channels" && (
              <>
                <Row title="飞书" sub="主人私聊 + 2 个群" right={status(true, "在跑")} />
                <Row title="企业微信" sub="还没配" right={<button className="rounded-full border border-[var(--line)] px-3.5 py-1.5 text-[13px] hover:bg-[var(--surface)]">连接</button>} />
                <Row title="钉钉" sub="还没配" right={<button className="rounded-full border border-[var(--line)] px-3.5 py-1.5 text-[13px] hover:bg-[var(--surface)]">连接</button>} />
                <Row title="邮件" sub="leo@… · 上次收信 3 分钟前" right={status(true, "在跑")} />
                <Row title="微信" sub="断了 · 10:02 发送失败：登录过期" right={status(false, "没在跑")} />
              </>
            )}
            {tab === "vault" && (
              <>
                <Row title="github" sub="12-20 录入 · 所有分身能用" right={<button className="text-[13px] text-[#d64040]">删除</button>} />
                <Row title="openai" sub="12-24 从聊天里自动收的 · 只给小管家" right={<button className="text-[13px] text-[#d64040]">删除</button>} />
                <div className="pt-4">
                  <button className="flex items-center gap-1.5 rounded-full bg-[var(--fg)] px-4 py-2 text-[13px] font-medium text-[var(--bg)]">
                    <Plus size={15} />
                    录入密钥
                  </button>
                </div>
              </>
            )}
            {tab === "spend" && (
              <div className="py-4">
                <SpendPanel />
              </div>
            )}
            {tab === "personas" && (
              <>
                {personas.slice(0, 3).map((p) => (
                  <Row key={p.id} title={p.name} sub={p.id === "main" ? "全部工具 · 不单独限额" : "只能读写文件、查网页 · 每天 $1"} right={<ChevronRight size={16} className="text-[var(--fg-3)]" />} />
                ))}
              </>
            )}
            {tab === "devices" && (
              <>
                <Row title="Leo 的 MacBook" sub="桌面 App · 现在在线" right={status(true, "在线")} />
                <Row title="iPhone" sub="通知 开 · 设备能力：位置、剪贴板" right={toggle(true)} />
                <div className="pt-4">
                  <button className="rounded-full border border-[var(--line)] px-4 py-2 text-[13px] hover:bg-[var(--surface)]">添加设备（扫码）</button>
                </div>
              </>
            )}
            {tab === "model" && <Row title="主模型" sub="百炼 · deepseek-v4.1-flash" right={<ChevronRight size={16} className="text-[var(--fg-3)]" />} />}
          </div>
        </div>
      </div>
    </div>
  );
}

export function App() {
  // 样稿开关：#dark 暗色，#settings=<页> 打开设置
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const f = () => setHash(location.hash);
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  const dark = hash.includes("dark");
  const settingsTab = /settings=(\w+)/.exec(hash)?.[1];
  const [active, setActive] = useState("main");
  const [settings, setSettings] = useState<string | undefined>(settingsTab);
  const [drawer, setDrawer] = useState(hash.includes("drawer"));
  useEffect(() => setSettings(settingsTab), [settingsTab]);
  useEffect(() => void document.documentElement.classList.toggle("dark", dark), [dark]);
  const persona = personas.find((p) => p.id === active)!;
  if (hash.includes("avatars")) return <Gallery />;
  return (
    <div className="flex h-full">
      <div className="hidden md:block">
        <Sidebar active={active} onPick={setActive} onSettings={() => setSettings("channels")} />
      </div>
      {drawer && (
        <div className="fixed inset-0 z-10 flex md:hidden">
          <Sidebar active={active} onPick={(id) => (setActive(id), setDrawer(false))} onSettings={() => setSettings("channels")} />
          <button aria-label="关闭" className="flex-1 bg-black/30" onClick={() => setDrawer(false)} />
        </div>
      )}
      <Chat persona={persona} onMenu={() => setDrawer(true)} />
      {settings && <Settings_ initial={settings} onClose={() => setSettings(undefined)} />}
    </div>
  );
}
