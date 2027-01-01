import { useState, type FormEvent } from "react";
import {
  ArrowRight,
  KeyRound,
  LoaderCircle,
  ShieldCheck,
} from "lucide-react";
import { Navigate, useNavigate } from "react-router-dom";

import { KnowledgeGraph } from "@/components/graph/knowledge-graph";
import { ProductMark } from "@/components/shared/product-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/features/auth/auth-context-value";
import { useI18n } from "@/lib/i18n";
import { authErrorMessage } from "./auth-messages";
import {
  getPasswordRuleSummary,
  passwordRuleViolations,
} from "./password-rules";

export function ChangePasswordPage() {
  const { tx } = useI18n();
  const auth = useAuth();
  const navigate = useNavigate();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [passwordConfirmation, setPasswordConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!auth.authenticated) {
    return <Navigate replace to="/auth/login" />;
  }
  if (auth.mustChangePassword === null) {
    return (
      <main aria-live="polite" className="grid min-h-svh place-items-center bg-background">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" />
          {tx("正在检查登录状态…", "Checking sign-in status…")}
        </div>
      </main>
    );
  }
  if (!auth.mustChangePassword) {
    return <Navigate replace to={`/w/${auth.workspaceId}/chat/new`} />;
  }

  async function submitPasswordChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (newPassword !== passwordConfirmation) {
      setError(tx("两次输入的新密码不一致。", "New passwords do not match."));
      return;
    }
    const violations = passwordRuleViolations(newPassword, auth.username);
    if (violations.length > 0) {
      setError(violations[0]);
      return;
    }
    setBusy(true);
    try {
      await auth.changePassword(currentPassword, newPassword);
      navigate(`/w/${auth.workspaceId}/chat/new`, { replace: true });
    } catch (reason) {
      setError(authErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-backdrop" aria-hidden="true">
        <KnowledgeGraph compact interactive={false} />
      </div>
      <section className="auth-modal" aria-labelledby="auth-title">
        <div className="auth-brand">
          <ProductMark className="brand__mark" />
          <strong>LearnGraph</strong>
        </div>
        <form className="auth-password-form" onSubmit={submitPasswordChange}>
          <div className="eyebrow">
            <ShieldCheck /> {tx("账号安全", "Account security")}
          </div>
          <h1 id="auth-title">{tx("设置新密码", "Set a new password")}</h1>
          <p className="form-intro">
            {tx("请先修改临时密码。保存后，临时密码将失效，其他设备会退出登录。", "Change your temporary password to continue. Saving will invalidate it and sign out your other devices.")}
          </p>
          <div className="field-stack">
            <Label htmlFor="current-password">{tx("当前临时密码", "Current temporary password")}</Label>
            <div className="field-with-icon">
              <KeyRound />
              <Input
                autoComplete="current-password"
                id="current-password"
                onChange={(event) => setCurrentPassword(event.target.value)}
                required
                type="password"
                value={currentPassword}
              />
            </div>
          </div>
          <div className="field-stack">
            <Label htmlFor="new-password">{tx("新密码", "New password")}</Label>
            <div className="field-with-icon">
              <KeyRound />
              <Input
                aria-describedby="new-password-hint"
                autoComplete="new-password"
                id="new-password"
                minLength={8}
                onChange={(event) => setNewPassword(event.target.value)}
                required
                type="password"
                value={newPassword}
              />
            </div>
            <p className="form-intro" id="new-password-hint">
              {getPasswordRuleSummary()}
            </p>
          </div>
          <div className="field-stack">
            <Label htmlFor="password-confirmation">{tx("再次输入新密码", "Confirm new password")}</Label>
            <div className="field-with-icon">
              <KeyRound />
              <Input
                autoComplete="new-password"
                id="password-confirmation"
                minLength={8}
                onChange={(event) => setPasswordConfirmation(event.target.value)}
                required
                type="password"
                value={passwordConfirmation}
              />
            </div>
          </div>
          {error && (
            <div className="form-error" role="alert">
              {error}
            </div>
          )}
          <Button className="auth-submit" disabled={busy} type="submit">
            {busy ? tx("正在更新…", "Updating…") : tx("保存并进入工作区", "Save and continue")}
            <ArrowRight />
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void auth.logout().catch(reason => setError(authErrorMessage(reason)))}>
            {tx("退出登录", "Sign out")}
          </Button>
        </form>
      </section>
    </main>
  );
}
