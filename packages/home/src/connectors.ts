/**
 * 有哪些渠道连接器、怎么启动（控制台「渠道」页显示）。凭证只放环境变量：这里只有变量名，没有值。
 * 每个连接器是单独的进程，用网关口令连进来；连上后自己报一下状态（channel-status），网关记在内存里。
 */
export interface ConnectorInfo {
  /** 渠道名（和连接器 createChannel 的 name 一样）。 */
  name: string;
  title: string;
  /** 启动命令（在仓库根目录跑）。 */
  command: string;
  /** 必须设的环境变量名。 */
  required: string[];
  /** 可选的环境变量名。 */
  optional: string[];
  note?: string;
}

export interface ChannelStatus {
  channel: string;
  /** 主人私聊的推送、提醒、审批走不走这个渠道。 */
  push: boolean;
  /** 主人在这个渠道的 id 设了没有。 */
  owner: boolean;
  /** 最近一次发送出错（没有就是一直正常）。 */
  error?: string;
  errorAt?: string;
}

export const CONNECTORS: ConnectorInfo[] = [
  {
    name: "feishu",
    title: "飞书",
    command: "pnpm feishu",
    required: ["FEISHU_APP_ID", "FEISHU_APP_SECRET"],
    optional: ["FEISHU_OWNER_OPEN_ID", "FEISHU_GROUPS", "FEISHU_GROUPS_ONLY", "FEISHU_ALLOW_VISITORS", "FEISHU_PUSH", "FEISHU_DOMAIN"],
  },
  {
    name: "dingtalk",
    title: "钉钉",
    command: "pnpm dingtalk",
    required: ["DINGTALK_CLIENT_ID", "DINGTALK_CLIENT_SECRET"],
    optional: ["DINGTALK_ROBOT_CODE", "DINGTALK_OWNER_STAFF_ID", "DINGTALK_GROUPS", "DINGTALK_GROUPS_ONLY", "DINGTALK_ALLOW_VISITORS", "DINGTALK_PUSH"],
  },
  {
    name: "wecom",
    title: "企业微信（智能机器人）",
    command: "pnpm wecom",
    required: ["WECOM_BOT_ID", "WECOM_BOT_SECRET"],
    optional: ["WECOM_OWNER_USERID", "WECOM_GROUPS", "WECOM_GROUPS_ONLY", "WECOM_ALLOW_VISITORS", "WECOM_PUSH", "WECOM_WS_URL"],
  },
  {
    name: "wechat",
    title: "个人微信",
    command: "pnpm wechat login（第一次，扫码）；之后 pnpm wechat",
    required: [],
    optional: ["WECHAT_ALLOW_VISITORS", "WECHAT_PUSH"],
    note: "凭证是扫码登录得到的，存在数据目录里（0600）",
  },
  {
    name: "email",
    title: "邮箱",
    command: "pnpm email",
    required: ["EMAIL_ADDRESS", "EMAIL_PASSWORD", "EMAIL_IMAP_HOST", "EMAIL_SMTP_HOST", "EMAIL_OWNER"],
    optional: ["EMAIL_USER", "EMAIL_IMAP_PORT", "EMAIL_SMTP_PORT", "EMAIL_ALLOW_FROM", "EMAIL_FROM_NAME", "EMAIL_POLL_SECONDS", "EMAIL_PUSH"],
  },
  {
    name: "worktool",
    title: "企微真号（WorkTool / 星云）",
    command: "pnpm worktool",
    required: [],
    optional: ["XINGYUN_INSTANCE", "XINGYUN_API_KEY", "XINGYUN_CALLBACK_SECRET", "XINGYUN_API", "WORKTOOL_ROBOT_ID", "WORKTOOL_CALLBACK_SECRET", "WORKTOOL_API", "WORKTOOL_PUBLIC_BASE", "WORKTOOL_ROBOT_NAME", "WORKTOOL_OWNER_ID", "WORKTOOL_GROUPS", "WORKTOOL_GROUPS_ONLY", "WORKTOOL_SMART_GROUPS", "WORKTOOL_PORT", "WORKTOOL_HOST"],
    note: "星云（XINGYUN_*）和 WorkTool（WORKTOOL_ROBOT_ID、WORKTOOL_CALLBACK_SECRET）二选一",
  },
  {
    name: "hxa",
    title: "HXA Connect",
    command: "pnpm hxa",
    required: ["HXA_HUB_URL", "HXA_ORG_ID", "HXA_TOKEN"],
    optional: ["HXA_THREADS", "HXA_THREADS_ONLY", "HXA_DM", "HXA_MAX_PER_HOUR"],
  },
  {
    name: "e2s",
    title: "二元空间",
    command: "pnpm e2s",
    required: ["E2S_BASE_URL", "E2S_BOT_TOKEN"],
    optional: ["E2S_OWNER_UID", "E2S_BOT_UID", "E2S_GROUPS", "E2S_GROUPS_ONLY", "E2S_ALLOW_VISITORS", "E2S_PUSH"],
  },
];
