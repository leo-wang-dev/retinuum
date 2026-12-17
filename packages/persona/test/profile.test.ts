import { mkdtemp, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPersona, loadPersonas } from "../src/index.ts";

const dir = () => mkdtemp(join(tmpdir(), "rt-persona-"));

describe("persona profiles", () => {
  it("an empty root still has main", async () => {
    const ps = loadPersonas(await dir());
    expect(ps.map((p) => p.id)).toEqual(["main"]);
    expect(ps[0]).toMatchObject({ id: "main", name: "主分身", instructions: "" });
  });

  it("creates with just a name and instructions; reads back tools and budget when present", async () => {
    const root = await dir();
    createPersona(root, { id: "travel", name: "旅行助理", instructions: "订票先问预算。\n不坐红眼。" });
    expect(await readFile(join(root, "travel/persona.md"), "utf8")).toBe("---\nname: 旅行助理\n---\n订票先问预算。\n不坐红眼。\n");
    await mkdir(join(root, "news"), { recursive: true });
    await writeFile(join(root, "news/persona.md"), "---\nname: 新闻\ntools: web_search, web_fetch\nbudget: 0.5\n---\n每天早上整理科技新闻\n");
    const ps = loadPersonas(root);
    expect(ps.map((p) => p.id)).toEqual(["main", "news", "travel"]);
    expect(ps.find((p) => p.id === "news")).toEqual({ id: "news", name: "新闻", instructions: "每天早上整理科技新闻", tools: ["web_search", "web_fetch"], budgetUsd: 0.5 });
    expect(ps.find((p) => p.id === "travel")).toEqual({ id: "travel", name: "旅行助理", instructions: "订票先问预算。\n不坐红眼。" });
  });

  it("rejects bad ids and duplicates", async () => {
    const root = await dir();
    for (const id of ["Main", "a~b", "a/b", "", "旅行", "x".repeat(40)]) expect(() => createPersona(root, { id, name: "n", instructions: "" })).toThrow();
    createPersona(root, { id: "travel", name: "t", instructions: "" });
    expect(() => createPersona(root, { id: "travel", name: "t", instructions: "" })).toThrow(/已经有/);
    expect(() => createPersona(root, { id: "main", name: "t", instructions: "" })).not.toThrow(); // main 没有文件时可以写一份做法说明
    expect(() => createPersona(root, { id: "main", name: "t", instructions: "" })).toThrow(/已经有/);
  });
});
