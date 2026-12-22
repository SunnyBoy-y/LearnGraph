import type { MessagePart } from "@/types/sessions";

export type ChannelAvatarKind = "companion" | "wechat" | "feishu";

export type ChannelAvatarState =
  | "idle"
  | "thinking"
  | "working"
  | "waiting"
  | "loafing"
  | "greeting"
  | "nodding"
  | "celebrating"
  | "error";
export const AVATAR_STATE_LABELS: Record<ChannelAvatarState, string> = {
  idle: "待机中",
  thinking: "正在思考",
  working: "正在处理任务",
  waiting: "等你确认",
  loafing: "摸会儿鱼",
  greeting: "跟你打招呼",
  nodding: "收到啦",
  celebrating: "完成啦",
  error: "遇到一点问题",
};

export function channelAvatarState(
  busy: boolean,
  parts: MessagePart[] = [],
  hasError = false,
): ChannelAvatarState {
  if (hasError) return "error";
  if (!busy) return "idle";
  const approvals = [
    "user_confirmation",
    "fetch_authorization",
    "egress_authorization",
  ];
  if (
    parts.some(
      (part) =>
        approvals.includes(part.type) &&
        part.status !== "failed" &&
        ![
          "approved",
          "denied",
          "expired",
          "cancelled",
          "resolved",
          "done",
        ].includes(
          String(part.data?.status || part.data?.state || "").toLowerCase(),
        ),
    )
  )
    return "waiting";
  if (
    parts.some(
      (part) =>
        ["tool_call", "sandbox_status", "subagent_task"].includes(part.type) &&
        (["pending", "streaming"].includes(part.status) ||
          ["queued", "running", "working", "starting"].includes(
            String(part.data?.status || "").toLowerCase(),
          )),
    )
  )
    return "working";
  return "thinking";
}
