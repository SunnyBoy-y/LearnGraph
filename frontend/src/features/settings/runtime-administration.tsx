import { useQuery } from "@tanstack/react-query";
import { RefreshCcw, TerminalSquare } from "lucide-react";
import { isNativeDesktop, useDesktopDeployment } from '@/lib/deployment-profile';
export { useDesktopDeployment } from '@/lib/deployment-profile';
import { getAgentSandboxReadiness } from "@/api/control";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/features/auth/auth-context-value";
import { tx, useI18n } from "@/lib/i18n";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { ReactNode } from "react";

export function RuntimeAdministration({ children }: { children: ReactNode }) {
  useI18n();
  const deployment = useDesktopDeployment();
  if (deployment.isPending) return <p role="status">{tx("正在检查运行环境…", "Checking runtime…")}</p>;
  if (deployment.isError) return <div role="alert" className="space-y-3">
    <p>{tx("无法检查部署类型", "Unable to check deployment type")}</p>
    <Button variant="outline" size="sm" onClick={() => void deployment.refetch()}>
      <RefreshCcw className="size-4" />{tx("重试", "Retry")}
    </Button>
  </div>;
  return isNativeDesktop(deployment.data)
    ? <DesktopRuntimeStatus /> : children;
}

export function DesktopRuntimeStatus() {
  useI18n();
  const deployment = useDesktopDeployment();
  const { workspaceId } = useAuth();
  const readiness = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "agent-sandbox-readiness"),
    queryFn: getAgentSandboxReadiness,
  });
  const macos = deployment.data?.native_runtime === "macos";
  const status = readiness.isPending ? tx("检查中", "Checking")
    : readiness.isError ? tx("检查失败", "Check failed")
    : readiness.data?.available ? tx("可用", "Ready") : tx("不可用", "Unavailable");
  const rows = [
    [tx("执行位置", "Execution host"), macos ? tx("此电脑 · macOS", "This PC · macOS") : tx("此电脑 · Windows", "This PC · Windows")],
    [tx("命令终端", "Shell"), macos ? "zsh / bash" : "PowerShell / CMD"],
    [tx("执行方式", "Execution mode"), tx("自动执行", "Automatic execution")],
    [tx("系统权限", "Permissions"), macos ? tx("当前 macOS 用户", "Current macOS user") : tx("当前 Windows 用户", "Current Windows user")],
    [tx("单次限制", "Per-command limits"), tx("60 秒 · 64 KiB 输出", "60 seconds · 64 KiB output")],
    [tx("进程清理", "Process cleanup"), tx("结束时清理子进程", "Stop child processes on completion")],
  ];
  return <section className="space-y-5" aria-label={tx("本机运行环境", "Local runtime")}>
    <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
      <div className="flex min-w-0 items-center gap-2">
        <TerminalSquare className="size-5 shrink-0" />
        <h2 className="text-base font-semibold">{tx("本机运行环境", "Local runtime")}</h2>
        <span role="status" className="text-sm text-muted-foreground">{status}</span>
      </div>
      <Button size="sm" variant="outline" disabled={readiness.isFetching} onClick={() => void readiness.refetch()}>
        <RefreshCcw className="size-4" />{tx("刷新状态", "Refresh status")}
      </Button>
    </header>
    <dl className="divide-y text-sm">
      {rows.map(([label, value]) => <div key={label} className="grid gap-1 py-3 sm:grid-cols-[10rem_1fr]">
        <dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 break-words">{value}</dd>
      </div>)}
    </dl>
    <p className="text-sm text-amber-700 dark:text-amber-400">
      {tx("本机命令不是隔离沙箱，可以访问当前用户的文件和网络。", "Native commands are not isolated and can access your files and network.")}
    </p>
    {readiness.data && !readiness.data.available ? <p role="alert" className="text-sm">
      {macos ? tx("请重新打开桌面工作区，并检查 /bin/zsh。", "Reopen the desktop workspace and check /bin/zsh.") : tx("请重新打开桌面工作区，并检查 Windows PowerShell 或 CMD。", "Reopen the desktop workspace and check Windows PowerShell or CMD.")}
    </p> : null}
  </section>;
}
