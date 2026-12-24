// 几个到处用的小件：图标按钮、按钮样式、对话里的卡片、设置里的一行。
import type { ReactNode } from "react";

export const cx = (...c: (string | false | undefined | null)[]) => c.filter(Boolean).join(" ");

export function IconButton({ children, label, onClick, className }: { children: ReactNode; label: string; onClick?: () => void; className?: string }) {
  return (
    <button aria-label={label} title={label} onClick={onClick} className={cx("flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--fg-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--fg)]", className)}>
      {children}
    </button>
  );
}

const btn = "rounded-xl px-3 py-2 text-[13.5px] font-medium transition disabled:opacity-50";
export const btnMain = `${btn} bg-[var(--fg)] text-[var(--bg)] hover:opacity-85`;
export const btnSoft = `${btn} bg-[var(--bg)] border border-[var(--line)] hover:bg-[var(--surface-2)]`;
export const pill = "rounded-full border border-[var(--line)] px-3.5 py-1.5 text-[13px] transition hover:bg-[var(--surface)] disabled:opacity-50";
export const input = "w-full rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[14px] outline-none transition placeholder:text-[var(--fg-3)] focus:border-[var(--fg-3)]";

/** 对话里的卡片（审批等）：一件事一张卡。 */
export function Card({ icon, title, sub, children, tone }: { icon: ReactNode; title: string; sub?: string; children?: ReactNode; tone?: "warn" }) {
  return (
    <div className={cx("w-full max-w-[460px] rounded-2xl border p-3", tone === "warn" ? "border-[var(--warn-line)] bg-[var(--warn-bg)]" : "border-[var(--line)] bg-[var(--surface)]")}>
      <div className="flex items-center gap-3 px-1 pb-3 pt-1">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--line)] bg-[var(--bg)] text-[var(--fg-2)]">{icon}</div>
        <div className="min-w-0">
          <div className="text-[14px] font-medium">{title}</div>
          {sub && <div className="text-[12.5px] text-[var(--fg-2)]">{sub}</div>}
        </div>
      </div>
      {children}
    </div>
  );
}

export function Row({ title, sub, right, onClick }: { title: ReactNode; sub?: ReactNode; right?: ReactNode; onClick?: () => void }) {
  return (
    <div onClick={onClick} className={cx("flex items-center gap-4 border-b border-[var(--line)] py-3.5 last:border-0", onClick && "cursor-pointer")}>
      <div className="min-w-0 flex-1">
        <div className="text-[14px]">{title}</div>
        {sub && <div className="text-[12.5px] text-[var(--fg-2)]">{sub}</div>}
      </div>
      {right}
    </div>
  );
}

export function Dot({ on, text }: { on: boolean; text: string }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[12.5px] text-[var(--fg-2)]">
      <span className={cx("h-1.5 w-1.5 rounded-full", on ? "bg-emerald-500" : "bg-[var(--fg-3)]")} />
      {text}
    </span>
  );
}

export const short = (v: unknown, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  return s.length > n ? s.slice(0, n) + "…" : s;
};

/** 时间：今天只写几点，昨天、前几天写日子。 */
export function when(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 864e5);
  if (diff === 0) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (diff === 1) return "昨天";
  if (diff < 7) return "周" + "日一二三四五六"[d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
