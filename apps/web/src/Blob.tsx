// 分身头像，三种风格（样稿里给主人挑）：
//   iris  虹膜：一只会呼吸的眼睛——虹膜纹理慢慢转，瞳孔一缩一放、跟着鼠标，偶尔眨眼（Retinuum 本来就是「视网膜」）
//   orb   光球：里面的彩色光慢慢流动，像一团有生命的光
//   dots  点阵：3×3 的圆点像呼吸一样此起彼伏，抽象、没有脸
// 每个分身颜色、节奏按 id 定（同一个分身每次长一样，几个分身不会同步动）。
// 状态：idle / thinking（在干活：更快、更亮）。系统设了「减少动态效果」就都不动。
import { useEffect, useRef, type CSSProperties } from "react";

export type BlobMood = "idle" | "thinking";
export type AvatarStyle = "iris" | "orb" | "dots";

function seeded(id: string) {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

// 所有头像共用一个鼠标监听（虹膜的瞳孔朝鼠标看）
const watchers = new Set<() => void>();
let mouse = { x: -1, y: -1 };
if (typeof window !== "undefined")
  addEventListener("pointermove", (e) => {
    mouse = { x: e.clientX, y: e.clientY };
    for (const f of watchers) f();
  });

export function Blob({ id, hue, size = 36, mood = "idle", variant = "iris" }: { id: string; hue: number; size?: number; mood?: BlobMood; variant?: AvatarStyle }) {
  const look = useRef<HTMLDivElement>(null);
  const r = seeded(id);
  const style = {
    "--size": `${size}px`,
    "--h": hue,
    "--c1": `hsl(${hue} 90% 64%)`,
    "--c2": `hsl(${hue + 30} 85% 48%)`,
    "--c3": `hsl(${hue - 35} 90% 70%)`,
    "--slow": `${7 + r() * 5}s`,
    "--blink": `${4 + r() * 4}s`,
    "--d1": `${-r() * 8}s`,
    "--d2": `${-r() * 8}s`,
  } as CSSProperties;

  useEffect(() => {
    const el = look.current;
    if (!el || variant !== "iris" || mood === "thinking") return;
    const f = () => {
      if (mouse.x < 0) return;
      const b = el.getBoundingClientRect();
      const dx = mouse.x - (b.left + b.width / 2);
      const dy = mouse.y - (b.top + b.height / 2);
      const d = Math.hypot(dx, dy) || 1;
      const k = Math.min(1, d / 300) * size * 0.1;
      el.style.transform = `translate(${(dx / d) * k}px, ${(dy / d) * k}px)`;
    };
    watchers.add(f);
    f();
    return () => void watchers.delete(f);
  }, [mood, size, variant]);

  if (variant === "orb")
    return (
      <div className={`av orb av-${mood}`} style={style} aria-hidden>
        <span className="orb-a" />
        <span className="orb-b" />
        <span className="orb-shine" />
      </div>
    );
  if (variant === "dots")
    return (
      <div className={`av dots av-${mood}`} style={style} aria-hidden>
        {Array.from({ length: 9 }, (_, i) => (
          <span key={i} className="dot" style={{ "--i": i, "--o": ((i * 7 + Math.floor(r() * 9)) % 9) / 9 } as CSSProperties} />
        ))}
      </div>
    );
  return (
    <div className={`av iris av-${mood}`} style={style} aria-hidden>
      <div className="iris-look" ref={look}>
        <span className="iris-ring" />
        <span className="iris-pupil" />
        <span className="iris-glint" />
      </div>
      <span className="iris-lid" />
    </div>
  );
}
