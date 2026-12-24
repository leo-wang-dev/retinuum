// 样稿用的假数据：接网关前先看样子。字段尽量贴近网关真给的（分身、对话、审批）。

export interface Persona {
  id: string;
  name: string;
  hue: number;
  preview: string;
  time: string;
  unread?: number;
  busy?: boolean;
  intro: string;
}

export const personas: Persona[] = [
  { id: "main", name: "小管家", hue: 222, preview: "今天的日程我排好了，下午 3 点和老周的会…", time: "22:31", unread: 2, busy: true, intro: "管日程、记事、跑腿；家里群和你的私聊都归我" },
  { id: "work", name: "工作助理", hue: 152, preview: "周报草稿写好了，你看下第三段要不要改", time: "21:05", intro: "写周报、整理会议纪要、盯项目进度" },
  { id: "study", name: "学习伙伴", hue: 28, preview: "今天的 5 个单词：ephemeral, lucid…", time: "昨天", intro: "每天陪你背单词、讲题，记得你哪里老错" },
  { id: "home", name: "家里群", hue: 330, preview: "周岚：周六聚餐菜单定了吗？", time: "昨天", intro: "家里群：周岚、爸妈都在，记着大家的忌口和日子" },
  { id: "ci", name: "CI 通知", hue: 268, preview: "nightly 失败了：tools-web 有 1 个用例超时", time: "周一", intro: "GitHub 推来的事件：CI 挂了、有人提了 PR" },
];

export type Item =
  | { kind: "user"; text: string; time: string }
  | { kind: "assistant"; text: string; steps?: { label: string; detail: string }[] }
  | { kind: "approval"; tool: string; reason: string; detail: string; n: number }
  | { kind: "vault"; name: string; hint: string }
  | { kind: "connector"; name: string; note: string }
  | { kind: "running"; label: string };

export const conversation: Item[] = [
  { kind: "user", text: "帮我看下明天上海的天气，顺便把周六聚餐的菜单发到家里群", time: "22:28" },
  {
    kind: "assistant",
    steps: [
      { label: "查了网页", detail: "weather.com.cn · 上海 7 天预报" },
      { label: "翻了记忆", detail: "周六聚餐 · 周岚提的菜单" },
    ],
    text: `### 明天上海\n多云转小雨，**8–13℃**，傍晚开始下雨，出门带伞。\n\n### 周六聚餐菜单\n- 红烧肉\n- 清蒸鲈鱼\n- 蒜蓉西兰花\n- 番茄蛋汤\n\n周岚上周说过不吃香菜，我已经去掉了。下面这条要发到「家里群」，需要你点一下。`,
  },
  { kind: "approval", n: 3, tool: "发消息到「家里群」（飞书）", reason: "这条要发给别人，按规矩先问你。", detail: "周六聚餐菜单：红烧肉、清蒸鲈鱼、蒜蓉西兰花、番茄蛋汤。有想加的菜周五前说～" },
  { kind: "user", text: "可以。另外帮我把 GitHub 的 token 存一下，以后查 CI 用", time: "22:30" },
  { kind: "vault", name: "GitHub token", hint: "存进密钥仓库：分身只看得到 {{vault:github}}，看不到值" },
  { kind: "connector", name: "飞书", note: "家里群在飞书上；连上以后能直接发" },
  { kind: "running", label: "正在发到家里群…" },
];

export const spend = { today: 0.42, daily: 5, week: [0.31, 0.58, 0.22, 0.9, 0.47, 0.12, 0.42] };
