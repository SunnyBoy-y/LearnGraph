import { MessageCircle, Network, Sparkles, Wallet } from "lucide-react";

export const COMPANION_NAME = "小愣";
export const WORKBENCH_LINKS = [
  { id: "companion", label: COMPANION_NAME, icon: MessageCircle },
  { id: "feed", label: "动态", icon: Sparkles },
  { id: "connectors", label: "连接器", icon: Network },
  { id: "ledger", label: "记账", icon: Wallet },
] as const;

export type ChannelWorkbenchView =
  | "im"
  | (typeof WORKBENCH_LINKS)[number]["id"];
