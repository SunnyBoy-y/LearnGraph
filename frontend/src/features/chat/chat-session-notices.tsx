import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useEffect, useState } from "react";
import { apiClient } from "@/api/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, LoaderCircle, Settings2, TerminalSquare, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { SandboxBuildProgress } from "@/components/shared/sandbox-build-progress";
import { toast } from '@/lib/notifications';
import { adaptivePollInterval } from '@/lib/network-quality';
import {
  getAgentSandboxReadiness,
  getCurrentUser,
  getSandboxBootstrapStatus,
  startSandboxBootstrap,
} from "@/api";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { workspaceQueryKey } from "@/lib/query-keys";

export function SandboxReadinessNotice({ workspaceId }: { workspaceId: string }) {
  useUiLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const readiness = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "agent-sandbox-readiness"),
    queryFn: getAgentSandboxReadiness,
    staleTime: 15_000,
    retry: false,
    refetchInterval: (query) =>
      adaptivePollInterval(query.state.data?.available === false ? 5_000 : 60_000),
  });
  const bootstrap = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "sandbox-bootstrap-status"),
    queryFn: getSandboxBootstrapStatus,
    // Banner also needs bootstrap state when the daemon is reachable but the
    // runner image is not initialized (readiness probe only pings Docker).
    enabled: readiness.data?.backend_id !== "desktop" && (
      readiness.data?.code === "sandbox_backend_unavailable" ||
      readiness.data?.available === true),
    refetchInterval: (query) =>
      adaptivePollInterval(query.state.data?.active_job ? 1_500 : false),
  });
  const initialize = useMutation({
    mutationFn: startSandboxBootstrap,
    onSuccess: (result) => {
      setConfirmOpen(false);
      if (!result.accepted && result.error_message) {
        toast.error(translateUi("沙箱初始化未启动", "Sandbox initialization did not start"), {
          description: result.error_message,
        });
        return;
      }
      toast.info(translateUi("正在准备运行环境", "Preparing the runtime"));
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "sandbox-bootstrap-status"),
        result.status,
      );
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "sandbox-bootstrap-status"),
      });
    },
    onError: (error) =>
      toast.error(translateUi("沙箱初始化失败", "Sandbox initialization failed"), {
        description: error instanceof Error ? error.message : translateUi("请稍后重试", "Please try again later"),
      }),
  });
  const currentUser = useQuery({
    queryKey: ["auth-me"],
    queryFn: getCurrentUser,
    staleTime: 5 * 60_000,
  });
  const isAdmin = Boolean(currentUser.data?.is_system_admin);

  useEffect(() => {
    if (!bootstrap.data?.image_ready) return;
    void queryClient.invalidateQueries({
      queryKey: workspaceQueryKey(workspaceId, "agent-sandbox-readiness"),
    });
  }, [bootstrap.data?.image_ready, queryClient, workspaceId]);

  if (
    dismissed ||
    readiness.data?.backend_id === "desktop" ||
    !readiness.data ||
    (readiness.data.code !== "sandbox_backend_unavailable" &&
      !(readiness.data.available && bootstrap.data && !bootstrap.data.image_ready))
  )
    return null;

  const status = bootstrap.data;
  const dockerMissing = status?.docker_installed === false;
  const dockerStopped =
    status?.docker_installed === true && status.docker_reachable === false;
  const needsInitialization =
    status?.docker_reachable === true && status.image_ready === false;
  const activeJob = status?.active_job;
  const memberGateRestricted = status?.member_bootstrap_allowed === false;
  const canTriggerInit = !memberGateRestricted || isAdmin;
  const title = dockerMissing
    ? translateUi("服务器执行环境尚未就绪", "Server execution environment is not ready")
    : dockerStopped
      ? translateUi("服务器执行服务未启动", "Server execution service is not running")
      : activeJob
        ? translateUi("正在初始化智能体沙箱", "Initializing agent sandbox")
        : needsInitialization
          ? translateUi("智能体沙箱尚未初始化", "Agent sandbox is not initialized")
          : translateUi("智能体沙箱暂不可用", "Agent sandbox is unavailable");
  const description = dockerMissing
    ? translateUi("部署服务器未检测到 Docker 执行环境，请联系工作区管理员配置。无需在浏览器所在的设备上安装 Docker；对话仍可继续。", "The deployment server has no Docker execution environment. Ask a workspace administrator to configure it. Docker is not required on your browser device; chat is still available.")
    : dockerStopped
      ? translateUi("部署服务器的 Docker 引擎当前不可达，请联系工作区管理员检查服务状态。文件与代码执行暂不可用，对话仍可继续。", "The deployment server's Docker engine is unreachable. Ask a workspace administrator to check it. File and code execution are unavailable; chat is still available.")
      : activeJob
        ? ""
        : needsInitialization
          ? canTriggerInit
            ? translateUi("已检测到可用的 Docker。是否现在构建并初始化智能体沙箱？首次初始化可能需要几分钟。未初始化前，沙箱工具不可用，但智能体对话仍可发送。", "Docker is ready. Build and initialize the agent sandbox now? The first initialization may take a few minutes. Agent chat is available even without sandbox tools.")
            : translateUi("已检测到可用的 Docker，但当前账号暂未被允许初始化沙箱。请联系工作区管理员在沙箱设置中开启「允许普通成员初始化沙箱」。", "Docker is ready, but this account cannot initialize the sandbox. Ask a workspace administrator to allow members to initialize it in sandbox settings.")
          : readiness.data.message;

  return (
    <>
      <div
        className="mb-2 flex w-full flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-amber-950 shadow-sm dark:border-amber-800 dark:bg-amber-950/45 dark:text-amber-100 sm:flex-row sm:items-center"
        role="alert"
      >
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-amber-200/70 dark:bg-amber-900">
          <TerminalSquare className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">{title}</p>
          {description ? (
            <p className="mt-0.5 text-xs leading-5 opacity-85">{description}</p>
          ) : null}
          {activeJob ? (
            <SandboxBuildProgress
              className="mt-2"
              job={activeJob}
              tone="amber"
            />
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {needsInitialization && !activeJob && canTriggerInit ? (
            <Button
              disabled={initialize.isPending || !status?.can_initialize}
              onClick={() => setConfirmOpen(true)}
              size="xs"
            >
              <TerminalSquare className="size-3.5" />
              {translateUi("立即初始化", "Initialize now")}
            </Button>
          ) : null}
          <Button
            onClick={() =>
              navigate(`/w/${workspaceId}/settings/extensions?tab=sandbox`)
            }
            size="xs"
            variant="outline"
          >
            <Settings2 className="size-3.5" />
            {translateUi("前往沙箱设置", "Open sandbox settings")}
          </Button>
          <Button
            aria-label={translateUi("关闭沙箱提醒", "Dismiss sandbox notice")}
            onClick={() => setDismissed(true)}
            size="icon-xs"
            variant="ghost"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>
      <AlertDialog onOpenChange={setConfirmOpen} open={confirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{translateUi("初始化智能体沙箱？", "Initialize agent sandbox?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {translateUi("LearnGraph 将使用本机 Docker 构建并登记隔离运行镜像。首次构建需要下载基础镜像，可能需要几分钟。", "LearnGraph will use local Docker to build and register an isolated runtime image. The first build downloads base images and may take a few minutes.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{translateUi("暂不初始化", "Not now")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={initialize.isPending}
              onClick={() => initialize.mutate()}
            >
              {initialize.isPending ? translateUi("正在启动…", "Starting…") : translateUi("同意并初始化", "Agree and initialize")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export type ImChannelStatusPayload = {
  configured?: boolean;
  connected?: boolean;
  bound?: boolean;
  connection_status?: string | null;
  session_expired?: boolean;
  last_error?: string | null;
  preferred_provider_id?: string | null;
  preferred_model_id?: string | null;
  active_reply_in_progress?: boolean;
};

export function ImChannelSessionBanner({
  channel,
  workspaceId,
  externalGenerating = false,
}: {
  channel: "wechat" | "feishu";
  workspaceId: string;
  externalGenerating?: boolean;
}) {
  useUiLocale();
  const navigate = useNavigate();
  const statusQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "im-channel-status", channel),
    queryFn: () =>
      apiClient.get<ImChannelStatusPayload>(
        channel === "wechat" ? "/im/wechat" : "/im/feishu",
      ),
    staleTime: 15_000,
    refetchInterval: (query) =>
      query.state.data?.active_reply_in_progress || externalGenerating
        ? 2_500
        : 30_000,
    retry: false,
  });

  const channelName = channel === "wechat" ? translateUi("微信", "WeChat") : translateUi("飞书", "Feishu");
  const label = translateUi("{v0} · 学习助手", "{v0} · Learning assistant", { v0: String(channelName) });
  const data = statusQuery.data;
  let statusBadge = translateUi("检查连接中", "Checking connection");
  let statusTone =
    "bg-muted text-muted-foreground border-border/70";
  if (statusQuery.isError) {
    statusBadge = translateUi("状态获取失败", "Failed to load status");
    statusTone =
      "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20";
  } else if (statusQuery.isSuccess && data) {
    if (data.session_expired) {
      statusBadge = translateUi("登录已失效", "Login expired");
      statusTone =
        "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20";
    } else if (!data.connected || !data.bound) {
      statusBadge = translateUi("未连接", "Disconnected");
      statusTone =
        "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20";
    } else if (
      data.connection_status === "retrying" ||
      data.connection_status === "error"
    ) {
      statusBadge = translateUi("重连中", "Reconnecting");
      statusTone =
        "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20";
    } else {
      statusBadge = translateUi("已连接", "Connected");
      statusTone =
        "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20";
    }
  }

  const showLastError = Boolean(
    statusQuery.isSuccess &&
      data?.last_error &&
      (data.session_expired ||
        !data.connected ||
        data.connection_status === "retrying" ||
        data.connection_status === "error"),
  );
  const showGenerating = Boolean(
    data?.active_reply_in_progress || externalGenerating,
  );

  return (
    <div
      className="shrink-0 border-b border-border/60 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80"
      data-testid="im-channel-session-banner-bar"
    >
      <div className="mx-auto w-full max-w-[var(--chat-rail-max-width,48rem)] px-3 py-2 sm:px-6">
        <div
          className="flex flex-col gap-1 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          data-testid="im-channel-session-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Bot className="size-3.5 text-primary" />
                {label}
              </span>
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
                  statusTone,
                )}
              >
                {statusBadge}
              </span>
              {showGenerating ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                  <LoaderCircle className="size-3 animate-spin" />
                  {channelName}{translateUi("端正在生成回复…", " is generating a response…")}
                </span>
              ) : null}
              {data?.preferred_model_id ? (
                <span
                  className="max-w-[14rem] truncate rounded-md bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                  title={translateUi("IM 端当前模型：{v0}", "Current IM model: {v0}", { v0: String(data.preferred_model_id) })}
                >
                  {translateUi("IM 模型：", "IM model: ")}{data.preferred_model_id}
                </span>
              ) : null}
              <span className="min-w-0">
                {translateUi("此会话同步自", "This conversation is synced from ")}{channelName}{translateUi("，网页端发送的新消息不会推送到", ". Messages sent here are not pushed to the ")}{channelName}{translateUi("客户端。", " client.")}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {statusQuery.isError ? (
                <Button
                  onClick={() => void statusQuery.refetch()}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {translateUi("重试", "Retry")}
                </Button>
              ) : null}
              <Button
                onClick={() =>
                  navigate(`/w/${workspaceId}/channels`)
                }
                size="xs"
                type="button"
                variant="ghost"
              >
                {translateUi("打开渠道中心", "Open channels")}
              </Button>
              <Button
                onClick={() =>
                  navigate(`/w/${workspaceId}/settings/extensions?tab=im`)
                }
                size="xs"
                type="button"
                variant="ghost"
              >
                <Settings2 className="size-3" />
                {translateUi("渠道设置", "Channel settings")}
              </Button>
            </div>
          </div>
          {showLastError ? (
            <p className="text-[11px] text-rose-600 dark:text-rose-400">
              {data?.last_error}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
