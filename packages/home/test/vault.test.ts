import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { obj } from "@earendil-works/pi-schema";
import type { ThreadKey } from "@retinuum/core";
import { decide, type ToolDefinition } from "@retinuum/loop";
import { describe, expect, it } from "vitest";
import { createVault, detectSecrets, fileVault, keychainVault, type VaultStore } from "../src/vault.ts";

// 测试里的「密钥」都现生成：仓库里不留看着像真密钥的字符串
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const rand = (n: number, chars = ALNUM) => Array.from(randomBytes(n), (b) => chars[b % chars.length]).join("");
const owner: ThreadKey = { persona: "main", thread: "owner-dm", trust: { kind: "owner", id: "leo" } };
const group: ThreadKey = { persona: "main", thread: "fam", trust: { kind: "group", id: "fam" } };
const tmp = () => mkdtempSync(join(tmpdir(), "rt-vault-"));

describe("detectSecrets", () => {
  it("finds provider tokens and long random strings", () => {
    const keys = [
      `sk-${rand(40)}`,
      `sk-ant-api03-${rand(60)}`,
      `gh${"p"}_${rand(36)}`,
      `github_pat_${rand(40)}`,
      `xox${"b"}-${rand(12, "0123456789")}-${rand(24)}`,
      `AKIA${rand(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`,
      `AIza${rand(35)}`,
      `eyJ${rand(20)}.eyJ${rand(30)}.${rand(43)}`,
      `-----BEGIN ${"PRIVATE"} KEY-----\n${rand(64)}\n${rand(20)}\n-----END ${"PRIVATE"} KEY-----`,
      Array.from({ length: 40 }, (_, i) => rand(1, ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789"][i % 3])).join(""), // 没有前缀的随机串
    ];
    for (const k of keys) {
      const hits = detectSecrets(`帮我用这个：${k} 谢谢`);
      expect(hits.map((h) => h.value), k).toEqual([k]);
    }
  });

  it("leaves ordinary text alone: hashes, UUIDs, identifiers, URLs with long ids, data URLs, paths", () => {
    const fine = [
      "今天下午三点开会，记得带电脑。",
      randomBytes(20).toString("hex"), // git 提交号（40 位十六进制）
      randomBytes(32).toString("hex"), // sha256
      "550e8400-e29b-41d4-a716-446655440000",
      "getUserAccountSettingsFromDatabaseV2",
      "ThisIsAVeryLongCamelCaseIdentifier12",
      "https://docs.google.com/document/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit",
      `data:image/png;base64,${rand(80)}`,
      "/Users/leo/Projects/retinuum/packages/home/src/vault.ts",
      "{{vault:pasted-20261220-ab12}}",
      "PERSONAL_ASSISTANT_DAILY_SUMMARY_ROUTINE_NAME_2026",
    ];
    for (const t of fine) expect(detectSecrets(t), t).toEqual([]);
  });

  // 第 12–13 块评审 #7：贴近真实的文字
  const mixed = (n: number) => Array.from({ length: n }, (_, i) => rand(1, ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789"][i % 3])).join("");
  it("realistic negatives: ids in paths and scheme-less URLs, key=<id>, channel message / chat ids", () => {
    const fine = [
      `看下 github.com/leo-wang-dev/retinuum/blob/${mixed(36)}/README.md`,
      `文件在 drive.google.com/file/d/${mixed(33)}/view`,
      `路径 ./build/${mixed(40)}/out.js`,
      `example.com?doc=${mixed(34)}`,
      `file_key=${mixed(40)}`,
      `msgid=${mixed(40)}`,
      `飞书消息 om_${mixed(32)} 回复一下`,
      `群 oc_${mixed(32)}`,
      `img_v3_02ab_${mixed(32)}`,
      `企微群 wr${mixed(30)} 里`,
      `外部联系人 wm${mixed(30)}`,
      `msg_${mixed(40)}`,
      `wxid_${mixed(32)}`,
    ];
    for (const t of fine) expect(detectSecrets(t), t).toEqual([]);
  });

  it("realistic positives: env lines, labelled secrets, Aliyun AccessKey ID and secret", () => {
    const id = `LTAI${rand(20)}`;
    const secret = rand(30);
    const yes: [string, string[]][] = [
      [`OPENAI_API_KEY=${mixed(48)}`, []],
      [`api_key=${mixed(40)}`, []],
      [`token: ${mixed(40)}`, []],
      [`AccessKey ID: ${id}\nAccessKey Secret: ${secret}`, [id, secret]],
      [`ALIBABA_CLOUD_ACCESS_KEY_ID=${id} ALIBABA_CLOUD_ACCESS_KEY_SECRET=${secret}`, [id, secret]],
      [`阿里云的 ${id} ${secret}`, [id, secret]],
      [`access_key_secret="${secret}"`, [secret]],
    ];
    for (const [t, want] of yes) {
      const got = detectSecrets(t).map((h) => h.value);
      if (want.length) expect(got, t).toEqual(want);
      else expect(got, t).toHaveLength(1);
    }
    // 30 位的串旁边没有 AccessKey ID、也没写是 Secret：不认
    expect(detectSecrets(`随便一个 ${secret}`)).toEqual([]);
  });
});

function storeContract(make: () => VaultStore) {
  it("set / get / list / delete; the list never has values", () => {
    const v = make();
    const value = `sk-${rand(30)}`;
    v.set("openai", { value, revoke: { url: "https://x.test/revoke" } }, "main");
    v.set("gh", { value: "second" });
    expect(v.get("openai")).toEqual({ value, revoke: { url: "https://x.test/revoke" } });
    expect(v.list()).toEqual([
      { name: "gh", created: expect.any(String), revocable: false },
      { name: "openai", created: expect.any(String), persona: "main", revocable: true },
    ]);
    expect(JSON.stringify(v.list())).not.toContain(value);
    expect(v.delete("openai")).toBe(true);
    expect(v.delete("openai")).toBe(false);
    expect(v.get("openai")).toBeUndefined();
    v.delete("gh");
  });
  it("rejects odd names", () => {
    expect(() => make().set("../x", { value: "v" })).toThrow("名字");
  });
}

describe("file vault", () => {
  const data = tmp();
  storeContract(() => fileVault(data));

  it("is encrypted at rest with a 0600 key file; another key cannot read it; a record moved to another name does not decrypt", () => {
    const d = tmp();
    const value = `sk-${rand(30)}`;
    fileVault(d).set("k", { value });
    expect(readFileSync(join(d, "vault.json"), "utf8")).not.toContain(value);
    expect(statSync(join(d, "vault.key")).mode & 0o777).toBe(0o600);
    expect(statSync(join(d, "vault.json")).mode & 0o777).toBe(0o600);
    expect(fileVault(d).get("k")!.value).toBe(value); // 重开还读得出
    expect(() => fileVault(d, randomBytes(32).toString("base64")).get("k")).toThrow();
    const all = JSON.parse(readFileSync(join(d, "vault.json"), "utf8"));
    writeFileSync(join(d, "vault.json"), JSON.stringify({ other: all.k }));
    expect(() => fileVault(d).get("other")).toThrow();
  });

  it("takes the key from RETINUUM_VAULT_KEY (base64 or hex), and then writes no key file", () => {
    const d = tmp();
    const hex = randomBytes(32).toString("hex");
    fileVault(d, hex).set("k", { value: "abcd" });
    expect(fileVault(d, Buffer.from(hex, "hex").toString("base64")).get("k")!.value).toBe("abcd");
    expect(() => statSync(join(d, "vault.key"))).toThrow();
    expect(() => fileVault(d, "too-short")).toThrow("32 字节");
  });
});

describe.skipIf(process.platform !== "darwin")("keychain vault (macOS)", () => {
  const service = `retinuum-vault-test:${randomBytes(4).toString("hex")}`;
  const data = tmp();
  storeContract(() => keychainVault(data, service));

  it("keeps the value in the keychain, not in the data dir", () => {
    const v = keychainVault(data, service);
    const value = `sk-${rand(30)}`;
    v.set("k", { value });
    try {
      expect(readFileSync(join(data, "vault-index.json"), "utf8")).not.toContain(value);
      expect(keychainVault(data, service).get("k")!.value).toBe(value);
    } finally {
      v.delete("k");
    }
    expect(v.get("k")).toBeUndefined();
  });
});

const echo = (name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  tool: { name, description: name, parameters: obj({}) },
  idempotent: true,
  async execute(args) {
    return { content: [{ type: "text", text: `got ${JSON.stringify(args)}` }] };
  },
  ...extra,
});
const ctxOf = (key: ThreadKey, cwd = "/") => ({ cwd, signal: new AbortController().signal, key });

describe("vault at work", () => {
  const setup = () => {
    const data = tmp();
    const v = createVault(fileVault(data), { data, now: () => new Date("2026-12-20T10:00:00Z") });
    return { data, v };
  };

  it("the owner's pasted key goes into the vault; the text the model sees has a ref and a note; a repeat reuses the name", () => {
    const { v } = setup();
    const key = `sk-${rand(40)}`;
    const t = v.inbound(owner, `我的 key 是 ${key}，帮我查余额`, "owner", false);
    expect(t).not.toContain(key);
    const name = /\{\{vault:(pasted-20261220-[0-9a-f]{8})\}\}/.exec(t)![1]!;
    expect(t).toContain("已存进密钥仓库");
    expect(v.list().map((m) => m.name)).toEqual([name]);
    const again = v.inbound(owner, `再说一遍 ${key}`, "owner", false);
    expect(again).toContain(`{{vault:${name}}}`);
    expect(v.list()).toHaveLength(1);
  });

  it("pasted names use the owner's local date and never overwrite an existing name", () => {
    const data = tmp();
    const suffixes = ["aaaaaaaa", "aaaaaaaa", "bbbbbbbb"];
    // 晚上 9 点（UTC 13:00）在上海已经是 21 号
    const v = createVault(fileVault(data), { data, now: () => new Date("2026-12-20T16:30:00Z"), timezone: "Asia/Shanghai", random: () => suffixes.shift()! });
    const [k1, k2] = [`sk-${rand(40)}`, `sk-${rand(40)}`];
    expect(v.inbound(owner, k1, "owner", false)).toContain("{{vault:pasted-20261221-aaaaaaaa}}");
    expect(v.inbound(owner, k2, "owner", false)).toContain("{{vault:pasted-20261221-bbbbbbbb}}"); // 撞名了就换一个
    const store = fileVault(data);
    expect(store.get("pasted-20261221-aaaaaaaa")!.value).toBe(k1);
    expect(store.get("pasted-20261221-bbbbbbbb")!.value).toBe(k2);
  });

  it("refuses values shorter than 8 characters (scrubbing them would mangle ordinary text)", () => {
    const { v } = setup();
    expect(() => v.set("pin", { value: "1234567" })).toThrow("至少 8");
    expect(v.list()).toEqual([]);
    v.set("pin", { value: "12345678" });
  });

  it("an entry that can't be decrypted is skipped and marked broken; the rest keeps working; the log has only its name", async () => {
    const data = tmp();
    const good = "correct-horse-battery";
    const bad = `sk-${rand(40)}`;
    fileVault(data).set("good", { value: good });
    fileVault(data, randomBytes(32).toString("hex")).set("bad", { value: bad }); // 另一把钥匙写的（比如后来设了 RETINUUM_VAULT_KEY）
    const logs: string[] = [];
    const v = createVault(fileVault(data), { data, log: (s) => logs.push(s) });
    expect(v.inbound(group, `看 ${good}`, "channel", true)).toBe("看 {{vault:good}}");
    expect(v.list()).toEqual([
      { name: "bad", created: expect.any(String), revocable: false, broken: true },
      { name: "good", created: expect.any(String), revocable: false },
    ]);
    expect(logs.join("\n")).toContain("bad");
    expect(logs.join("\n")).not.toContain(bad);
    const [bash] = v.wrapTools([echo("bash")]);
    expect(JSON.stringify(await bash!.execute({ command: "x", env: { A: "{{vault:bad}}" } }, ctxOf(owner)))).toContain("读不出来");
    expect(JSON.stringify(await bash!.execute({ command: "x", env: { A: "{{vault:good}}" } }, ctxOf(owner)))).toContain("got");
    expect((await v.delete("bad")).deleted).toBe(true);
    expect(v.list().map((m) => m.name)).toEqual(["good"]);
  });

  it("values stay in memory: messages and tool calls don't read the store again; set/delete update it in place", async () => {
    const data = tmp();
    const inner = fileVault(data);
    inner.set("a", { value: "aaaaaaaa-1" });
    inner.set("b", { value: "bbbbbbbb-2" });
    let gets = 0;
    const store: VaultStore = { ...inner, backend: "file", list: () => inner.list(), get: (n) => (gets++, inner.get(n)), set: (...a) => inner.set(...a), delete: (n) => inner.delete(n) };
    const v = createVault(store, { data });
    v.inbound(owner, "x aaaaaaaa-1", "owner", false);
    expect(gets).toBe(2);
    const [bash] = v.wrapTools([echo("bash")]);
    for (let i = 0; i < 5; i++) {
      v.inbound(group, `y ${rand(10)} bbbbbbbb-2`, "channel", true);
      await bash!.execute({ command: "x", env: { A: "{{vault:a}}" } }, ctxOf(owner));
    }
    v.set("c", { value: "cccccccc-3" });
    expect(v.inbound(group, "cccccccc-3", "channel", true)).toBe("{{vault:c}}");
    v.inbound(owner, `新的 sk-${rand(40)}`, "owner", false);
    await v.delete("a");
    expect(v.inbound(group, "aaaaaaaa-1", "channel", true)).toBe("aaaaaaaa-1");
    expect(gets).toBe(3); // 开头读了 a、b 两条；之后只有 delete 读了一次 a（看有没有吊销请求）
  });

  it("someone else's key-like text is just hidden, not stored; a known value is replaced by its ref everywhere", () => {
    const { v } = setup();
    const key = `gh${"p"}_${rand(36)}`;
    expect(v.inbound(group, `token ${key}`, "channel", true)).toBe("token [疑似密钥，已隐去]");
    expect(v.inbound(owner, `token ${key}`, "event", true)).toBe("token [疑似密钥，已隐去]"); // 主人域但不是主人原话
    expect(v.list()).toEqual([]);
    v.set("mine", { value: "hunter2-pass" });
    expect(v.inbound(group, "密码是 hunter2-pass", "channel", true)).toBe("密码是 {{vault:mine}}");
  });

  it("refs in the tool's slots become real values at execution; the output is scrubbed back to refs", async () => {
    const { v } = setup();
    v.set("gh", { value: "real-secret-value" });
    const [bash, fetch] = v.wrapTools([echo("bash"), echo("web_fetch")]);
    const b = await bash!.execute({ command: "curl -H \"Authorization: $T\"", env: { T: "Bearer {{vault:gh}}" } }, ctxOf(owner));
    expect(b.isError).toBeFalsy();
    expect(JSON.stringify(b.content)).toContain("Bearer {{vault:gh}}"); // 工具拿到的是真值，回来的输出里又换回了引用
    expect(JSON.stringify(b.content)).not.toContain("real-secret-value");
    let seen: unknown;
    const [spy] = v.wrapTools([{ ...echo("web_fetch"), execute: async (a) => ((seen = a), { content: [{ type: "text", text: "ok" }] }) }]);
    await spy!.execute({ url: "https://api.test", headers: { authorization: "token {{vault:gh}}" }, body: "{{vault:gh}}" }, ctxOf(owner));
    expect(seen).toEqual({ url: "https://api.test", headers: { authorization: "token real-secret-value" }, body: "real-secret-value" });
    // 不在槽里的引用不换（命令、网址原样）
    await spy!.execute({ url: "https://api.test/{{vault:gh}}" }, ctxOf(owner));
    expect(seen).toEqual({ url: "https://api.test/{{vault:gh}}" });
    void fetch;
  });

  it("any tool's output that contains a stored value is scrubbed", async () => {
    const { v } = setup();
    v.set("pw", { value: "correct-horse-battery" });
    const [read] = v.wrapTools([{ ...echo("read"), execute: async () => ({ content: [{ type: "text", text: "PASSWORD=correct-horse-battery\n" }] }) }]);
    expect(JSON.stringify((await read!.execute({ path: "x" }, ctxOf(owner))).content)).toContain("PASSWORD={{vault:pw}}");
  });

  it("refuses refs outside the owner's threads, unknown names, and names scoped to another persona", async () => {
    const { v } = setup();
    v.set("travel-key", { value: "tttttttt" }, "travel");
    const [bash] = v.wrapTools([echo("bash")]);
    const run = async (key: ThreadKey, ref: string) => JSON.stringify(await bash!.execute({ command: "x", env: { A: ref } }, ctxOf(key)));
    expect(await run(group, "{{vault:travel-key}}")).toContain("只有主人的对话");
    expect(await run(owner, "{{vault:nope}}")).toContain("没有 nope");
    expect(await run(owner, "{{vault:travel-key}}")).toContain("没有 travel-key");
    expect(await run({ ...owner, persona: "travel" }, "{{vault:travel-key}}")).toContain("got");
  });

  it("a call with a ref counts as outbound: in a tainted turn it needs the owner's approval, even if always-allowed", () => {
    const { v } = setup();
    v.set("gh", { value: "xxxxxxxx" });
    const [bash] = v.wrapTools([echo("bash")]);
    const info = (args: unknown) => ({ name: "bash", args, def: bash!, tainted: true, alwaysAllowed: true, cwd: "/" });
    expect(decide({ tools: ["*"] }, info({ command: "ls", env: { T: "{{vault:gh}}" } })).kind).toBe("ask");
    expect(decide({ tools: ["*"] }, info({ command: "ls" })).kind).toBe("allow");
  });

  it("the file tools cannot read or write the vault's own files, nor the other secrets in the data dir", async () => {
    const { v, data } = setup();
    v.set("k", { value: "vvvvvvvv" });
    const [read] = v.wrapTools([echo("read")]);
    for (const p of [join(data, "vault.json"), join(data, "vault.key"), "vault.key", join(data, "VAULT.JSON"), join(data, "gateway.token"), join(data, "hooks.json"), join(data, "push", "vapid.json"), "push/../clients.json"]) expect((await read!.execute({ path: p }, ctxOf(owner, data))).isError, p).toBe(true);
    expect((await read!.execute({ path: join(data, "other.json") }, ctxOf(owner, data))).isError).toBeFalsy();
  });

  it("facts list only the names this persona can use, only in owner threads", () => {
    const { v } = setup();
    expect(v.facts(owner)).toBe("");
    v.set("a", { value: "aaaaaaaa" });
    v.set("b", { value: "bbbbbbbb" }, "travel");
    expect(v.facts(owner)).toContain("能用的密钥：a。");
    expect(v.facts({ ...owner, persona: "travel" })).toContain("a、b");
    expect(v.facts(group)).toBe("");
    expect(v.facts(owner)).not.toContain("aaaaaaaa");
  });
});
