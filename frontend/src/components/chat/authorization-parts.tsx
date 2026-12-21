import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { confirmSkillDeletion } from "@/api/extensions";
import { decideFetchAuthorization, resumeFetchAuthorization } from "@/api/fetch-authorizations";
import { decideEgressApproval, resumeEgressApproval } from "@/api/egress";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/features/auth/auth-context-value";
import { toast } from '@/lib/notifications';
import type { FetchAuthorizationData, FetchAuthorizationDecision } from "@/types/fetch-authorization";
import type { EgressAuthorizationCardData, EgressAuthorizationDecision } from "@/types/egress";
import { type PartData } from "./message-part-data";
import { EmptyPart } from "./message-part-fields";

export function UserConfirmationPart({ data }: { data: PartData }) {
  useUiLocale();
  const confirmationId =
    typeof data?.confirmation_id === "string" ? data.confirmation_id : "";
  const skillName =
    typeof data?.skill_name === "string" ? data.skill_name : "";
  const [confirmationText, setConfirmationText] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<"pending" | "submitting" | "confirmed">(
    "pending",
  );
  const [error, setError] = useState("");

  if (!confirmationId || !skillName) {
    return <EmptyPart>{translateUi("删除确认请求无效或已过期。", "The deletion confirmation is invalid or expired.")}</EmptyPart>;
  }
  if (status === "confirmed") {
    return (
      <section className="rounded-xl border border-destructive/30 bg-destructive/5 p-4">
        <strong>{translateUi("Skill 已由用户确认删除", "Skill deletion confirmed by user")}</strong>
      </section>
    );
  }
  return (
    <section
      aria-label={`永久删除 Skill ${skillName}`}
      className="space-y-4 rounded-xl border border-destructive/40 bg-destructive/5 p-4"
    >
      <div>
        <strong className="text-destructive">{translateUi("需要用户本人二次确认", "Personal confirmation required")}</strong>
        <p className="mt-1 text-sm text-muted-foreground">
          {translateUi("永久删除 Skill“", "Permanently delete skill “")}{skillName}{translateUi("”不可恢复。智能体不能代替你完成此操作。", "” cannot be undone. The agent cannot confirm this action for you.")}
        </p>
      </div>
      <Label>
        {translateUi("输入 Skill 名称", "Enter skill name")}
        <Input
          autoComplete="off"
          onChange={(event) => setConfirmationText(event.currentTarget.value)}
          value={confirmationText}
        />
      </Label>
      <Label>
        {translateUi("输入当前账户密码", "Enter your account password")}
        <Input
          autoComplete="current-password"
          onChange={(event) => setPassword(event.currentTarget.value)}
          type="password"
          value={password}
        />
      </Label>
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <Button
        disabled={
          status === "submitting" ||
          confirmationText !== skillName ||
          password.length === 0
        }
        onClick={(event) => {
          if (!event.isTrusted) return;
          setStatus("submitting");
          setError("");
          void confirmSkillDeletion(
            confirmationId,
            confirmationText,
            password,
          )
            .then(() => {
              setPassword("");
              setStatus("confirmed");
            })
            .catch((reason: unknown) => {
              setStatus("pending");
              setError(
                reason instanceof Error ? reason.message : translateUi("删除确认失败", "Deletion confirmation failed"),
              );
            });
        }}
        variant="destructive"
      >
        {status === "submitting" ? translateUi("正在确认…", "Confirming…") : translateUi("由我本人确认永久删除", "I confirm permanent deletion")}
      </Button>
    </section>
  );
}

export function WebFetchAuthorizationCard({ data }: { data: FetchAuthorizationData }) {
  useUiLocale();
  const requestId = data.authorization_request_id ?? "";
  const [state, setState] = useState<"pending" | "submitting" | "approved" | "denied">(
    data.authorization_status === "approved" || data.decision === "allow_once" || data.decision === "allow_always"
      ? "approved"
      : data.authorization_status === "denied" || data.decision === "deny"
        ? "denied"
        : "pending",
  );
  const [error, setError] = useState("");
  const decide = async (decision: FetchAuthorizationDecision) => {
    if (!requestId) return;
    setState("submitting");
    setError("");
    try {
      await decideFetchAuthorization(requestId, decision);
      if (decision !== "deny" && data.resume_mode === "server") {
        await resumeFetchAuthorization(requestId);
      } else if (decision !== "deny" && data.requested_url && data.resume_mode !== "server") {
        window.dispatchEvent(new CustomEvent("learngraph:compose", {
          detail: { content: `已批准读取 ${data.requested_url}，请继续使用 ${data.tool_name === "read_paper" ? translateUi("read_paper（沿用上一轮的 provider 和 paper_id）读取论文原文", "Read the paper with read_paper using the previous provider and paper_id") : data.tool_name === "browser_read_page" ? translateUi("browser_read_page 获取网页内容", "Read the page with browser_read_page") : translateUi("fetch_web_page 获取网页内容", "Read the page with fetch_web_page")}。`, autoSend: true },
        }));
      }
      // Refresh persisted history after every decision (including deny) so a
      // remount or a second browser shows the terminal card, not a live one.
      window.dispatchEvent(
        new CustomEvent("learngraph:refresh-messages"),
      );
      setState(decision === "deny" ? "denied" : "approved");
      toast.success(
        decision === "allow_always"
          ? translateUi("已加入你的网页抓取白名单", "Added to your web-fetch allowlist")
          : decision === "allow_once"
            ? translateUi("已允许本次抓取", "Allowed this fetch")
            : translateUi("已拒绝网页抓取", "Web fetch denied"),
      );
    } catch (cause) {
      setState("pending");
      setError(cause instanceof Error ? cause.message : translateUi("授权操作失败", "Permission update failed"));
    }
  };
  if (!requestId) return null;
  if (state === "approved" || state === "denied") {
    return <section className="mt-3 rounded-xl border border-muted p-4 text-sm text-muted-foreground">{state === "approved" ? translateUi("网页抓取已获授权。", "Web fetch authorized.") : translateUi("已拒绝本次网页抓取。", "This web fetch was denied.")}</section>;
  }
  return (
    <section aria-label={translateUi("网页抓取授权", "Web fetch permission")} className="mt-3 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/25">
      <div>
        <strong className="text-amber-700 dark:text-amber-400">{translateUi("需要网页抓取授权", "Web fetch permission required")}</strong>
        <p className="mt-1 break-words text-sm text-foreground">{data.message_zh || `我将使用${data.tool_label || translateUi("网页抓取工具", "Web fetch tool")}抓取${data.requested_url || "该"}网页，是否批准？`}</p>
        {data.hostname ? <p className="mt-1 text-xs text-muted-foreground">{translateUi("域名：", "Domain: ")}{data.hostname}</p> : null}
      </div>
      {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_once")} size="sm">{state === "submitting" ? "处理中…" : translateUi("本次允许", "Allow once")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_always")} size="sm" variant="outline">{translateUi("以后都允许", "Always allow")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("deny")} size="sm" variant="ghost">{translateUi("拒绝", "Deny")}</Button>
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">
        {translateUi("此授权只放行网页抓取操作（应用层）。若抓取由沙箱容器执行，其网络出站仍受 「Egress 审批」（网络层）约束，两者相互独立。", "This authorizes application-level web fetching only. Sandbox network traffic still requires separate egress approval.")}
      </p>
    </section>
  );
}

export function EgressAuthorizationCard({ data }: { data: EgressAuthorizationCardData }) {
  useUiLocale();
  const requestId = data.authorization_request_id ?? "";
  const [state, setState] = useState<"pending" | "submitting" | "approved" | "denied">(
    data.authorization_status === "approved" || data.decision === "allow_once" || data.decision === "allow_always"
      ? "approved"
      : data.authorization_status === "denied" || data.decision === "deny"
        ? "denied"
        : "pending",
  );
  const [error, setError] = useState("");
  const decide = async (decision: EgressAuthorizationDecision) => {
    if (!requestId) return;
    setState("submitting");
    setError("");
    try {
      await decideEgressApproval(requestId, decision);
      if (decision !== "deny" && data.resume_mode === "server") {
        // Server-side resume: re-inject the approval into the suspended Agent
        // turn and re-run the model (D2.1 T4.1).
        await resumeEgressApproval(requestId);
      } else if (decision !== "deny" && data.hostname) {
        // Agent-mode fallback: prompt the model to retry the exact tool request.
        // Trusted downloads bind allow_once to request_spec_sha256 server-side.
        const isAcquisition = data.tool_name === "download_external_image" || data.tool_name === "download_github_source";
        window.dispatchEvent(new CustomEvent("learngraph:compose", {
          detail: {
            content: isAcquisition
              ? `已批准${data.tool_label || translateUi("外部下载工具", "External download tool")}访问主机 ${data.hostname}。请使用与刚才完全相同的参数继续该下载。`
              : `已批准沙箱访问主机 ${data.hostname}。请继续执行刚才需要该主机的命令。`,
            autoSend: true,
          },
        }));
      }
      // Refresh persisted history after every decision (including deny) so a
      // remount or a second browser shows the terminal card, not a live one.
      window.dispatchEvent(new CustomEvent("learngraph:refresh-messages"));
      setState(decision === "deny" ? "denied" : "approved");
      toast.success(
        decision === "allow_always"
          ? translateUi("已加入 Egress 允许列表", "Added to egress allowlist")
          : decision === "allow_once"
            ? translateUi("已允许本次出站访问", "Allowed this outbound request")
            : translateUi("已拒绝出站访问", "Outbound request denied"),
      );
    } catch (cause) {
      setState("pending");
      setError(cause instanceof Error ? cause.message : translateUi("授权操作失败", "Permission update failed"));
    }
  };
  const isAcquisition = data.tool_name === "download_external_image" || data.tool_name === "download_github_source";
  const capabilityLabel = isAcquisition ? (data.tool_label || translateUi("外部下载工具", "External download tool")) : translateUi("沙箱出站访问", "Sandbox outbound access");
  if (!requestId) return null;
  if (state === "approved" || state === "denied") {
    return <section className="mt-3 rounded-xl border border-muted p-4 text-sm text-muted-foreground">{state === "approved" ? `${capabilityLabel}已获授权。` : `已拒绝${capabilityLabel}。`}</section>;
  }
  return (
    <section aria-label={isAcquisition ? translateUi("外部下载授权", "External download permission") : translateUi("沙箱出站授权", "Sandbox egress permission")} className="mt-3 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/25">
      <div>
        <strong className="text-amber-700 dark:text-amber-400">{translateUi("需要", "Requires ")}{capabilityLabel}{translateUi("授权", "Authorize")}</strong>
        <p className="mt-1 break-words text-sm text-foreground">{data.message_zh || `智能体需要访问主机 ${data.hostname || "该"}主机，是否批准？`}</p>
        {data.hostname ? <p className="mt-1 text-xs text-muted-foreground">{translateUi("主机：", "Host: ")}{data.hostname}</p> : null}
        {data.destination_path ? <p className="mt-1 break-all text-xs text-muted-foreground">{translateUi("写入：", "Written: ")}{data.destination_path}</p> : null}
      </div>
      {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_once")} size="sm">{state === "submitting" ? "处理中…" : translateUi("允许一次", "Allow once")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_always")} size="sm" variant="outline">{translateUi("总是允许", "Always allow")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("deny")} size="sm" variant="ghost">{translateUi("拒绝", "Deny")}</Button>
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">
        {isAcquisition
          ? translateUi("下载由宿主侧受控网关执行；沙箱仍保持断网。允许一次会绑定本次资源请求摘要，重定向到新主机时会再次审批。", "Downloads use a controlled host gateway; the sandbox remains offline. One-time approval is bound to this request. Redirects to another host require approval again.")
          : translateUi("此授权只放行沙箱容器访问该主机的网络流量（网络层）。搜索与网页抓取的应用层白名单相互独立。", "This authorizes sandbox network access to this host only. Search and web-fetch allowlists remain separate.")}
      </p>
    </section>
  );
}

export function FetchSetupNoticePart({ data }: { data: PartData }) {
  useUiLocale();
  const { workspaceId } = useAuth();
  const navigate = useNavigate();
  const storageKey = `learngraph:fetch-setup-dismissed:${workspaceId}`;
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });
  if (dismissed) return null;
  const settingsPath =
    typeof data?.settings_path === "string" && data.settings_path
      ? data.settings_path
      : `/w/${workspaceId}/settings/providers`;
  return (
    <section
      aria-label={translateUi("网页抓取未配置提示", "Web fetch not configured")}
      className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-muted bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
    >
      <span className="min-w-0 flex-1">
        {translateUi("本轮已用联网搜索回答。配置网页抓取工具后，可直接读取你发送的网页全文，回答更精准。", "This response used web search. Configure web fetching to read the full pages you share for more precise answers.")}
      </span>
      <Button
        onClick={() => navigate(settingsPath)}
        size="sm"
        variant="outline"
        className="h-7 px-2 text-xs"
      >
        {translateUi("去配置", "Configure")}
      </Button>
      <Button
        onClick={() => {
          try {
            localStorage.setItem(storageKey, "1");
          } catch {
            /* ignore quota/security errors */
          }
          setDismissed(true);
        }}
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs"
      >
        {translateUi("不再提示", "Don't show again")}
      </Button>
    </section>
  );
}
