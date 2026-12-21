import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Bot, LockKeyhole } from "lucide-react";
import { toast } from '@/lib/notifications';
import {
  pollCodexDeviceLogin,
  pollCopilotDeviceLogin,
  startCopilotDeviceLogin,
  startCodexDeviceLogin,
} from "@/api";
import { Button } from "@/components/ui/button";
import type { CodexDeviceLoginStart, CopilotDeviceLoginStart } from "@/types/providers";

export function CodexDeviceLoginPanel({
  hasCredential,
  onAuthorized,
}: {
  hasCredential: boolean;
  onAuthorized: (secret: string, planType: string | null) => void;
}) {
  useUiLocale();
  const [login, setLogin] = useState<CodexDeviceLoginStart | null>(null);
  const [error, setError] = useState<string>();
  const [waiting, setWaiting] = useState(false);

  const start = useMutation({
    mutationFn: startCodexDeviceLogin,
    onSuccess: (data) => {
      setError(undefined);
      setLogin(data);
      setWaiting(true);
      window.open(data.verification_url, "_blank", "noopener,noreferrer");
    },
    onError: (mutationError: Error) => setError(mutationError.message),
  });

  useEffect(() => {
    if (!login || !waiting) return;
    let cancelled = false;
    let polling = false;
    let consecutiveFailures = 0;
    // The device code expires after 15 minutes upstream; stop polling then so
    // a forgotten dialog cannot keep calling the login endpoint forever.
    const deadline = Date.now() + 15 * 60 * 1000;
    const timer = window.setInterval(async () => {
      if (cancelled || polling) return;
      if (Date.now() > deadline) {
        setWaiting(false);
        setError(translateUi("设备码已过期，请重新发起直登。", "Device code expired. Start sign-in again."));
        return;
      }
      polling = true;
      try {
        const result = await pollCodexDeviceLogin({
          device_auth_id: login.device_auth_id,
          user_code: login.user_code,
        });
        if (cancelled) return;
        consecutiveFailures = 0;
        setError(undefined);
        if (result.status !== "authorized" || !result.api_key) return;
        setWaiting(false);
        onAuthorized(result.api_key, result.plan_type);
        toast.success(translateUi("Codex 直登成功，凭据已填入", "Codex sign-in complete. Credentials filled in"));
      } catch (pollError) {
        if (cancelled) return;
        consecutiveFailures += 1;
        // A single proxy/network hiccup must not abort the device-code login:
        // keep polling and only give up after repeated consecutive failures.
        if (consecutiveFailures >= 3) {
          setWaiting(false);
          setError(
            pollError instanceof Error
              ? pollError.message
              : translateUi("Codex 直登轮询失败", "Codex sign-in polling failed"),
          );
        } else {
          setError(
            pollError instanceof Error
              ? `直登轮询暂时失败（${pollError.message}），正在重试…`
              : translateUi("直登轮询暂时失败，正在重试…", "Sign-in polling failed temporarily. Retrying…"),
          );
        }
      } finally {
        polling = false;
      }
    }, Math.max(1, login.interval_seconds) * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [login, waiting, onAuthorized]);

  return (
    <div className="space-y-2 rounded-xl border bg-muted/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium">
          {translateUi("使用 ChatGPT 账号直登（设备码授权）", "Sign in with ChatGPT (device authorization)")}
        </p>
        <Button
          disabled={start.isPending || waiting}
          onClick={() => start.mutate()}
          size="xs"
          type="button"
          variant="outline"
        >
          <LockKeyhole className="size-3" />
          {waiting ? translateUi("等待授权…", "Waiting for authorization…") : hasCredential ? translateUi("重新直登", "Sign in again") : translateUi("开始直登", "Start sign-in")}
        </Button>
      </div>
      {login ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">
            {translateUi("在打开的页面输入配对码后完成授权；本页会自动收取凭据。", "Enter the pairing code on the opened page. Credentials will be received here automatically.")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-md border bg-background px-2 py-1 font-mono text-sm tracking-widest">
              {login.user_code}
            </code>
            <a
              className="text-xs text-primary underline-offset-4 hover:underline"
              href={login.verification_url}
              rel="noreferrer"
              target="_blank"
            >
              {translateUi("重新打开授权页 ↗", "Reopen authorization page ↗")}
            </a>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function CopilotDeviceLoginPanel({
  hasCredential,
  onAuthorized,
}: {
  hasCredential: boolean;
  onAuthorized: (secret: string) => void;
}) {
  useUiLocale();
  const [login, setLogin] = useState<CopilotDeviceLoginStart | null>(null);
  const [error, setError] = useState<string>();
  const [waiting, setWaiting] = useState(false);

  const start = useMutation({
    mutationFn: startCopilotDeviceLogin,
    onSuccess: (data) => {
      setError(undefined);
      setLogin(data);
      setWaiting(true);
      window.open(data.verification_url, "_blank", "noopener,noreferrer");
    },
    onError: (mutationError: Error) => setError(mutationError.message),
  });

  useEffect(() => {
    if (!login || !waiting) return;
    let cancelled = false;
    let polling = false;
    let consecutiveFailures = 0;
    const deadline = Date.now() + 15 * 60 * 1000;
    const timer = window.setInterval(async () => {
      if (cancelled || polling) return;
      if (Date.now() > deadline) {
        setWaiting(false);
        setError(translateUi("GitHub 设备码已过期，请重新授权。", "GitHub device code expired. Authorize again."));
        return;
      }
      polling = true;
      try {
        const result = await pollCopilotDeviceLogin({
          device_auth_id: login.device_auth_id,
          user_code: login.user_code,
        });
        if (cancelled) return;
        consecutiveFailures = 0;
        setError(undefined);
        if (result.status !== "authorized" || !result.api_key) return;
        setWaiting(false);
        onAuthorized(result.api_key);
        toast.success(translateUi("GitHub Copilot 授权成功，凭据已填入", "GitHub Copilot authorized. Credentials filled in"));
      } catch (pollError) {
        if (cancelled) return;
        consecutiveFailures += 1;
        // A single proxy/network hiccup must not abort the device-code login:
        // keep polling and only give up after repeated consecutive failures.
        if (consecutiveFailures >= 3) {
          setWaiting(false);
          setError(
            pollError instanceof Error
              ? pollError.message
              : translateUi("GitHub Copilot 授权轮询失败", "GitHub Copilot authorization polling failed"),
          );
        } else {
          setError(
            pollError instanceof Error
              ? `授权轮询暂时失败（${pollError.message}），正在重试…`
              : translateUi("授权轮询暂时失败，正在重试…", "Authorization polling failed temporarily. Retrying…"),
          );
        }
      } finally {
        polling = false;
      }
    }, Math.max(1, login.interval_seconds) * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [login, waiting, onAuthorized]);

  return (
    <div className="space-y-2 rounded-xl border bg-muted/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium">{translateUi("使用 GitHub 账号授权 Copilot", "Authorize Copilot with GitHub")}</p>
        <Button
          disabled={start.isPending || waiting}
          onClick={() => start.mutate()}
          size="xs"
          type="button"
          variant="outline"
        >
          <LockKeyhole className="size-3" />
          {waiting ? translateUi("等待授权…", "Waiting for authorization…") : hasCredential ? translateUi("重新授权", "Authorize again") : translateUi("开始授权", "Start authorization")}
        </Button>
      </div>
      {login ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">
            {translateUi("在 GitHub 页面输入配对码；完成后本页会自动收取凭据。", "Enter the pairing code on GitHub. Credentials will appear here automatically.")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-md border bg-background px-2 py-1 font-mono text-sm tracking-widest">
              {login.user_code}
            </code>
            <a
              className="text-xs text-primary underline-offset-4 hover:underline"
              href={login.verification_url}
              rel="noreferrer"
              target="_blank"
            >
              {translateUi("重新打开授权页 ↗", "Reopen authorization page ↗")}
            </a>
          </div>
        </div>
      ) : null}
      {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
    </div>
  );
}

export function QuickBrandIcon({ iconUrl, name }: { iconUrl?: string; name: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  if (!iconUrl || failedUrl === iconUrl) {
    return <Bot className="size-4 text-foreground" />;
  }
  return (
    <img
      alt={`${name} 图标`}
      className="size-6 object-contain"
      onError={() => setFailedUrl(iconUrl)}
      src={iconUrl}
    />
  );
}
