// 分身头像：一团会呼吸的软糖，有一双会眨、会看你鼠标的眼睛。
// 每个分身颜色、形状节奏、眨眼时机都按 id 定（同一个分身每次长一样，几个分身不会一起眨眼）。
// 状态：idle 呼吸 + 偶尔眨眼；thinking 往上看、轻轻弹；系统设了「减少动态效果」就都不动。
import { useEffect, useRef, type CSSProperties } from "react";

export type BlobMood = "idle" | "thinking";

/** 简单的字符串哈希 → 0..1 的伪随机数序列 */
function seeded(id: string) {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

// 所有头像共用一个鼠标监听：眼睛朝鼠标看
const watchers = new Set<() => void>();
let mouse = { x: -1, y: -1 };
if (typeof window !== "undefined")
  addEventListener("pointermove", (e) => {
    mouse = { x: e.clientX, y: e.clientY };
    for (const f of watchers) f();
  });

export function Blob({ id, hue, size = 36, mood = "idle" }: { id: string; hue: number; size?: number; mood?: BlobMood }) {
  const eyes = useRef<HTMLDivElement>(null);
  const r = seeded(id);
  const style = {
    "--size": `${size}px`,
    "--c1": `hsl(${hue} 90% 66%)`,
    "--c2": `hsl(${hue + 28} 80% 50%)`,
    "--morph": `${6 + r() * 4}s`,
    "--blink": `${3.5 + r() * 4}s`,
    "--blink-delay": `${-r() * 6}s`,
    "--morph-delay": `${-r() * 8}s`,
    "--gap": `${0.17 + r() * 0.06}`,
  } as CSSProperties;

  useEffect(() => {
    const el = eyes.current;
    if (!el || mood === "thinking") return;
    const look = () => {
      if (mouse.x < 0) return;
      const b = el.getBoundingClientRect();
      const dx = mouse.x - (b.left + b.width / 2);
      const dy = mouse.y - (b.top + b.height / 2);
      const d = Math.hypot(dx, dy) || 1;
      const k = Math.min(1, d / 300) * size * 0.06; // 离得越远看得越偏，最多偏一点点
      el.style.transform = `translate(${(dx / d) * k}px, ${(dy / d) * k}px)`;
    };
    watchers.add(look);
    look();
    return () => void watchers.delete(look);
  }, [mood, size]);

  return (
    <div className={`blob blob-${mood}`} style={style} aria-hidden>
      <div className="blob-body" />
      <div className="blob-eyes" ref={eyes}>
        <span className="blob-eye" />
        <span className="blob-eye" />
      </div>
    </div>
  );
}
