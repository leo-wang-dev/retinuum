// 分身头像：一团流动的光。颜色、节奏按分身 id 定（同一个分身每次一样，几个分身不会同步）；
// busy（在干活）时转快、发亮。系统设了「减少动态效果」就不动（CSS 里管）。
import type { CSSProperties } from "react";

function hash(s: string) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

/** 分身的颜色（色相）：按 id 散开。 */
export const hueOf = (id: string) => (id === "main" ? 222 : hash(id) % 360);

export function Orb({ id, size = 36, busy }: { id: string; size?: number; busy?: boolean }) {
  const h = hash(id);
  const hue = hueOf(id);
  const style = {
    "--size": `${size}px`,
    "--h": hue,
    "--c1": `hsl(${hue} 90% 64%)`,
    "--c2": `hsl(${hue + 30} 85% 48%)`,
    "--c3": `hsl(${hue - 35} 90% 70%)`,
    "--slow": `${7 + (h % 50) / 10}s`,
    "--d1": `${-(h % 80) / 10}s`,
    "--d2": `${-((h >> 8) % 80) / 10}s`,
  } as CSSProperties;
  return (
    <div className={busy ? "orb busy" : "orb"} style={style} aria-hidden>
      <span className="orb-a" />
      <span className="orb-b" />
      <span className="orb-shine" />
    </div>
  );
}
