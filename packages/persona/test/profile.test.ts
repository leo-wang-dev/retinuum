import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPersona, loadPersonas } from "../src/index.ts";

const dir = () => mkdtemp(join(tmpdir(), "rt-persona-"));

describe("personas", () => {
  it("an empty root still has main", async () => {
    expect(loadPersonas(await dir())).toEqual([{ id: "main", instructions: "" }]);
  });

  it("a persona is its AGENT.md; main comes first", async () => {
    const root = await dir();
    createPersona(root, "travel", "订票先问预算。\n不坐红眼。");
    createPersona(root, "main", "主分身的做法");
    expect(await readFile(join(root, "travel/AGENT.md"), "utf8")).toBe("订票先问预算。\n不坐红眼。\n");
    expect(loadPersonas(root)).toEqual([{ id: "main", instructions: "主分身的做法" }, { id: "travel", instructions: "订票先问预算。\n不坐红眼。" }]);
  });

  it("rejects bad ids and duplicates", async () => {
    const root = await dir();
    for (const id of ["Main", "a~b", "a/b", "", "旅行", "x".repeat(40)]) expect(() => createPersona(root, id, "")).toThrow();
    createPersona(root, "travel", "");
    expect(() => createPersona(root, "travel", "")).toThrow(/已经有/);
  });
});
