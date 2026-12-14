import { tx } from "@/lib/i18n";
import type { SandboxAgentReadiness } from "@/types/control";

export function runtimeUnavailableNotice(readiness: Pick<SandboxAgentReadiness, "backend_id" | "message" | "remediation_steps" | "platform">) {
  if (readiness.backend_id === "desktop") {
    const macos = readiness.platform === "macos_native";
    return {
      title: tx("本机命令暂不可用", "Local commands unavailable"),
      description: macos
        ? tx("对话仍可继续。请重新打开桌面工作区，并检查 /bin/zsh。", "Chat is still available. Reopen the desktop workspace and check /bin/zsh.")
        : tx("对话仍可继续。请重新打开桌面工作区，并检查 Windows PowerShell 或 CMD。", "Chat is still available. Reopen the desktop workspace and check Windows PowerShell or CMD."),
    };
  }
  return {
    title: tx("服务器沙箱暂不可用", "Server sandbox unavailable"),
    description: [
      readiness.message,
      tx("对话仍可继续；执行环境由部署服务器提供，请联系工作区管理员检查。", "Chat is still available. Execution runs on the deployment server; ask a workspace administrator to check it."),
      readiness.remediation_steps?.[0],
    ].filter(Boolean).join(" "),
  };
}
