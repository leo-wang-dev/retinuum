import { describe, expect, it } from "vitest";
import { personaTemplates } from "../src/index.ts";

describe("persona templates", () => {
  it("ships a few templates; each id is a valid persona id and the first line is '名字：一句话'", () => {
    const ts = personaTemplates();
    expect(ts.map((t) => t.id)).toEqual(["household", "study", "work"]);
    expect(ts.map((t) => t.title)).toEqual(["家庭管家", "学习伙伴", "工作助理"]);
    for (const t of ts) {
      expect(t.id).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
      expect(t.text.split("\n")[0]).toMatch(/^.+：.+/);
    }
  });
});
