/**
 * 手机 App：配对 → 对话（每个分身和主人的私聊）、审批、设置（通知、设备节点）。
 * 和网关说的是控制台同一套 WebSocket 协议（lib/gateway），主人身份用配对换来的这台手机自己的令牌。
 */
import { CameraView, useCameraPermissions } from "expo-camera";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { FlatList, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { connect, type Gateway, type GatewayState } from "../lib/gateway";
import { parsePairLink, redeem, wsUrl } from "../lib/link";
import { startNode, type NodeConn } from "../lib/node";
import { line, type Approval, type LogEvent, type ThreadKey } from "../lib/protocol";
import { capabilities } from "./capabilities";
import { registerApns } from "./notifications";
import { forget, loadNodeSettings, loadSaved, save, saveNodeSettings, type NodeSettings, type Saved } from "./store";

export default function App() {
  const [saved, setSaved] = useState<Saved | undefined | null>(null);
  useEffect(() => void loadSaved().then(setSaved), []);
  return (
    <View style={s.root}>
      <StatusBar style="auto" />
      {saved === null ? <Text style={s.mute}>…</Text> : saved ? <Main saved={saved} onUnpair={async () => (await forget(), setSaved(undefined))} /> : <Pair onPaired={setSaved} />}
    </View>
  );
}

function Pair({ onPaired }: { onPaired(s: Saved): void }) {
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  const [scan, setScan] = useState(false);
  const [perm, ask] = useCameraPermissions();
  const busy = useRef(false);
  const go = async (raw: string) => {
    if (busy.current) return;
    const link = parsePairLink(raw);
    if (!link) return setErr("不是配对链接（形如 https://<网关>/pair#<码>）");
    busy.current = true;
    try {
      const r = await redeem(link.base, link.code);
      const saved = { base: link.base, token: r.token, name: r.name };
      await save(saved);
      onPaired(saved);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setScan(false);
    } finally {
      busy.current = false;
    }
  };
  if (scan && perm?.granted) return <CameraView style={{ flex: 1 }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={(r) => void go(r.data)} />;
  return (
    <View style={s.pad}>
      <Text style={s.h1}>配对</Text>
      <Text style={s.mute}>在电脑上跑 pnpm gateway pair --name iphone --url https://&lt;网关&gt;，扫它打出的二维码，或者把链接粘贴到下面。</Text>
      <Pressable style={s.btn} onPress={async () => ((perm?.granted || (await ask()).granted) ? setScan(true) : setErr("没有相机权限"))}>
        <Text style={s.btnText}>扫二维码</Text>
      </Pressable>
      <TextInput style={s.input} value={text} onChangeText={setText} placeholder="https://…/pair#…" autoCapitalize="none" autoCorrect={false} />
      <Pressable style={s.btn} onPress={() => void go(text)}>
        <Text style={s.btnText}>配对</Text>
      </Pressable>
      {!!err && <Text style={s.err}>{err}</Text>}
    </View>
  );
}

type Tab = "chat" | "approvals" | "settings";

function Main({ saved, onUnpair }: { saved: Saved; onUnpair(): void }) {
  const [st, setSt] = useState<GatewayState>({ pending: [], online: false });
  const [tab, setTab] = useState<Tab>("chat");
  const gw = useRef<Gateway | null>(null);
  useEffect(() => {
    const g = connect(wsUrl(saved.base), saved.token, setSt);
    gw.current = g;
    return () => g.close();
  }, [saved.base, saved.token]);

  // 设备节点：开着时另开一条 node 连接（令牌每次现要：node-token）
  const [node, setNode] = useState<NodeSettings>({ enabled: false, caps: {} });
  const [nodeState, setNodeState] = useState<{ online: boolean; error?: string }>({ online: false });
  const nodeConn = useRef<NodeConn | null>(null);
  const capsRef = useRef<Record<string, boolean>>({});
  capsRef.current = node.caps;
  useEffect(() => void loadNodeSettings().then(setNode), []);
  useEffect(() => {
    if (!node.enabled || !st.online || nodeConn.current) return;
    let cancelled = false;
    (gw.current!.call({ type: "node-token" }) as Promise<{ token: string }>).then(
      (r) => {
        if (!cancelled) nodeConn.current = startNode(wsUrl(saved.base), r.token, capabilities, (n) => !!capsRef.current[n], { onState: setNodeState });
      },
      (e: Error) => setNodeState({ online: false, error: e.message }),
    );
    return () => {
      cancelled = true;
    };
  }, [node.enabled, st.online]);
  useEffect(() => {
    if (node.enabled) return;
    nodeConn.current?.close();
    nodeConn.current = null;
    setNodeState({ online: false });
  }, [node.enabled]);
  useEffect(() => () => nodeConn.current?.close(), []);
  const changeNode = (n: NodeSettings) => {
    setNode(n);
    capsRef.current = n.caps;
    void saveNodeSettings(n);
    nodeConn.current?.advertise();
  };

  if (st.unauthorized)
    return (
      <View style={s.pad}>
        <Text style={s.err}>这台手机的令牌不对或已被吊销。</Text>
        <Pressable style={s.btn} onPress={onUnpair}>
          <Text style={s.btnText}>重新配对</Text>
        </Pressable>
      </View>
    );
  return (
    <View style={{ flex: 1 }}>
      <View style={s.bar}>
        <Text style={s.mute}>{st.online ? `已连上 · ${saved.name}` : "连接中…"}</Text>
        {st.mismatch && <Text style={s.err}>网关版本和 App 不一样，更新 App</Text>}
      </View>
      <View style={{ flex: 1 }}>
        {tab === "chat" && gw.current && st.ready && <Chat gw={gw.current} st={st} />}
        {tab === "approvals" && gw.current && <Approvals gw={gw.current} pending={st.pending} />}
        {tab === "settings" && <Settings saved={saved} node={node} nodeState={nodeState} onNode={changeNode} onUnpair={onUnpair} />}
      </View>
      <View style={s.tabs}>
        {(
          [
            ["chat", "对话"],
            ["approvals", `审批${st.pending.length ? ` (${st.pending.length})` : ""}`],
            ["settings", "设置"],
          ] as const
        ).map(([t, label]) => (
          <Pressable key={t} style={s.tab} onPress={() => setTab(t)}>
            <Text style={[s.tabText, tab === t && s.tabOn]}>{label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function Chat({ gw, st }: { gw: Gateway; st: GatewayState }) {
  const personas = st.ready?.personas ?? [];
  const [persona, setPersona] = useState(personas[0]?.id ?? "main");
  const key: ThreadKey = { persona, thread: "owner-dm", trust: st.ready!.owner };
  const [events, setEvents] = useState<LogEvent[]>([]);
  const [stream, setStream] = useState("");
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    setEvents([]);
    setStream("");
    gw.call({ type: "history", persona, thread: "owner-dm", limit: 300 }).then((xs) => setEvents(xs as LogEvent[]), (e: Error) => setErr(e.message));
    return gw.on((ev) => {
      if (!("key" in ev) || !ev.key || ev.key.persona !== persona || ev.key.thread !== "owner-dm") return;
      if (ev.type === "event") {
        setEvents((xs) => (xs.some((x) => x.seq === ev.event.seq) ? xs : [...xs, ev.event]));
        if (ev.event.type === "llm/response") setStream("");
      } else if (ev.type === "delta" && ev.delta.type === "text") setStream((x) => x + (ev.delta.text ?? ""));
    });
  }, [persona, st.online]);
  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    try {
      await gw.call({ type: "send", key, text });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setDraft(text);
    }
  };
  const lines = events.flatMap((e) => line(e) ?? []);
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
      <ScrollView horizontal style={s.personas} contentContainerStyle={{ gap: 8 }}>
        {personas.map((p) => (
          <Pressable key={p.id} onPress={() => setPersona(p.id)}>
            <Text style={[s.chip, p.id === persona && s.tabOn]}>{p.id}</Text>
          </Pressable>
        ))}
      </ScrollView>
      {!!err && <Text style={s.err}>{err}</Text>}
      <FlatList
        style={{ flex: 1 }}
        data={stream ? [...lines, { k: -1, who: "bot" as const, text: stream }] : lines}
        keyExtractor={(l) => String(l.k)}
        renderItem={({ item }) => <Text style={[s.msg, item.who === "me" ? s.me : item.who === "tool" ? s.tool : null]}>{item.text}</Text>}
      />
      <View style={s.row}>
        <TextInput style={[s.input, { flex: 1 }]} value={draft} onChangeText={setDraft} placeholder="说点什么" multiline />
        <Pressable style={s.btn} onPress={() => void send()}>
          <Text style={s.btnText}>发送</Text>
        </Pressable>
        <Pressable style={s.btnGhost} onPress={() => void gw.call({ type: "abort", key }).catch(() => {})}>
          <Text>停</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

function Approvals({ gw, pending }: { gw: Gateway; pending: Approval[] }) {
  const [busy, setBusy] = useState(0);
  const [err, setErr] = useState("");
  const answer = async (a: Approval, choice: "once" | "always" | "deny") => {
    setBusy(a.n);
    try {
      const r = (await gw.call({ type: "answer", key: a.key, seq: a.seq, choice })) as { ok: boolean; was?: string };
      if (!r.ok) setErr(`#${a.n} 已经答过了（${r.was ?? "过期"}）`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(0);
    }
  };
  if (!pending.length) return <Text style={[s.mute, s.pad]}>没有等你批的。</Text>;
  return (
    <ScrollView contentContainerStyle={s.pad}>
      {!!err && <Text style={s.err}>{err}</Text>}
      {pending.map((a) => (
        <View key={a.n} style={s.card}>
          <Text style={s.b}>
            #{a.n} {a.name}
          </Text>
          <Text style={s.mute}>
            {a.key.persona} / {a.key.thread}
          </Text>
          <Text>{a.reason}</Text>
          <Text style={s.code}>{JSON.stringify(a.args, null, 2).slice(0, 2000)}</Text>
          <View style={s.row}>
            <Pressable style={s.btn} disabled={busy === a.n} onPress={() => void answer(a, "once")}>
              <Text style={s.btnText}>这次可以</Text>
            </Pressable>
            <Pressable style={s.btnGhost} disabled={busy === a.n} onPress={() => void answer(a, "always")}>
              <Text>以后都可以</Text>
            </Pressable>
            <Pressable style={s.btnGhost} disabled={busy === a.n} onPress={() => void answer(a, "deny")}>
              <Text>不行</Text>
            </Pressable>
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

function Settings({ saved, node, nodeState, onNode, onUnpair }: { saved: Saved; node: NodeSettings; nodeState: { online: boolean; error?: string }; onNode(n: NodeSettings): void; onUnpair(): void }) {
  const [push, setPush] = useState("");
  return (
    <ScrollView contentContainerStyle={s.pad}>
      <Text style={s.h2}>网关</Text>
      <Text>{saved.base}</Text>
      <Text style={s.mute}>这台手机：{saved.name}</Text>

      <Text style={s.h2}>通知</Text>
      <Pressable style={s.btn} onPress={() => registerApns(saved.base, saved.token).then((t) => setPush(`已注册（${t}…）`), (e: Error) => setPush(e.message))}>
        <Text style={s.btnText}>在这台手机上收通知</Text>
      </Pressable>
      {!!push && <Text style={s.mute}>{push}</Text>}

      <Text style={s.h2}>设备节点</Text>
      <Text style={s.mute}>打开后分身能用下面打开的能力（定位、通知、剪贴板）；第一次用到时系统还会再问一次。</Text>
      <View style={s.row}>
        <Text style={{ flex: 1 }}>让分身用这台手机</Text>
        <Switch value={node.enabled} onValueChange={(v) => onNode({ ...node, enabled: v })} />
      </View>
      {node.enabled && <Text style={nodeState.error ? s.err : s.mute}>{nodeState.error ?? (nodeState.online ? "已连上" : "连接中…")}</Text>}
      {capabilities.map((c) => (
        <View key={c.name} style={s.row}>
          <View style={{ flex: 1 }}>
            <Text>{c.name}</Text>
            <Text style={s.mute}>{c.description}</Text>
          </View>
          <Switch value={!!node.caps[c.name]} onValueChange={(v) => onNode({ ...node, caps: { ...node.caps, [c.name]: v } })} />
        </View>
      ))}

      <Pressable style={[s.btnGhost, { marginTop: 24 }]} onPress={onUnpair}>
        <Text style={s.err}>取消配对（忘掉令牌）</Text>
      </Pressable>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, paddingTop: 54, backgroundColor: "#fff" },
  pad: { padding: 16, gap: 10 },
  h1: { fontSize: 24, fontWeight: "600" },
  h2: { fontSize: 17, fontWeight: "600", marginTop: 16 },
  b: { fontWeight: "600" },
  mute: { color: "#888" },
  err: { color: "#c33" },
  input: { borderWidth: 1, borderColor: "#ccc", borderRadius: 8, padding: 10, minHeight: 40 },
  btn: { backgroundColor: "#2b6cb0", borderRadius: 8, paddingVertical: 10, paddingHorizontal: 14, alignItems: "center" },
  btnGhost: { borderWidth: 1, borderColor: "#ccc", borderRadius: 8, paddingVertical: 10, paddingHorizontal: 14, alignItems: "center" },
  btnText: { color: "#fff", fontWeight: "600" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, padding: 8 },
  bar: { paddingHorizontal: 16, paddingBottom: 6 },
  tabs: { flexDirection: "row", borderTopWidth: 1, borderColor: "#eee", paddingBottom: 24 },
  tab: { flex: 1, alignItems: "center", paddingVertical: 12 },
  tabText: { color: "#666" },
  tabOn: { color: "#2b6cb0", fontWeight: "600" },
  personas: { flexGrow: 0, paddingHorizontal: 16, paddingVertical: 6 },
  chip: { paddingHorizontal: 10, paddingVertical: 4, borderWidth: 1, borderColor: "#ddd", borderRadius: 12 },
  msg: { marginHorizontal: 12, marginVertical: 4, padding: 10, borderRadius: 10, backgroundColor: "#f2f2f2", alignSelf: "flex-start", maxWidth: "85%" },
  me: { alignSelf: "flex-end", backgroundColor: "#d8e8ff" },
  tool: { backgroundColor: "transparent", color: "#888", fontSize: 12 },
  card: { borderWidth: 1, borderColor: "#eee", borderRadius: 10, padding: 12, gap: 6 },
  code: { fontFamily: "Menlo", fontSize: 12, color: "#555" },
});
