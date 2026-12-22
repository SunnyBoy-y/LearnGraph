import { tx as translateUi } from '@/lib/i18n'
import { useState, type FormEvent, useEffect } from "react";
import {
  ArrowRight,
  Globe,
  KeyRound,
  LockKeyhole,
  Sparkles,
  UserRound,
} from "lucide-react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { apiClient } from "@/api/client";
import { fetchDeploymentProfile } from "@/api/deployment";
import { KnowledgeGraph } from "@/components/graph/knowledge-graph";
import { ProductMark } from "@/components/shared/product-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/features/auth/auth-context-value";
import { useI18n } from "@/lib/i18n";
import { postLoginPath } from "./post-login-redirect";
import { authErrorMessage, getSessionExpiredMessage } from "./auth-messages";
import { ConnectQrCode } from "@/features/mobile/ConnectQrCode";
import { isNativeApp } from "@/lib/native-bridge";
import {
  getPasswordRuleSummary,
  passwordRuleViolations,
} from "./password-rules";

export function LoginPage() {
  const { locale, preference, setPreference, tx } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { demoLogin, login, register } = useAuth();
  const [demoLoginEnabled, setDemoLoginEnabled] = useState(false);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirmation, setPasswordConfirmation] = useState("");
  const [registerMode, setRegisterMode] = useState(false);
  const [registrationEnabled, setRegistrationEnabled] = useState(true);
  const [needsInitialAdminSetup, setNeedsInitialAdminSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() =>
    searchParams.get("reason") === "session_expired"
      ? getSessionExpiredMessage()
      : "",
  );

  function returnToAfterLogin(workspaceId: string): string {
    const from = (location.state as { from?: string } | null)?.from;
    // App.tsx 的守卫在登出时会把上一个账户的工作区路径写进 state.from；
    // 换账户登录后必须忽略它，否则会先跳进对方工作区再被 403 弹回。
    return postLoginPath(from, workspaceId);
  }

  useEffect(() => {
    let cancelled = false;
    fetchDeploymentProfile()
      .then((profile) => {
        if (!cancelled) {
          setRegistrationEnabled(profile.registration_enabled);
          const noAdminYet = profile.admin_setup_required === true;
          setNeedsInitialAdminSetup(noAdminYet);
          if (noAdminYet && profile.registration_enabled) {
            setRegisterMode(true);
          }
          setDemoLoginEnabled(
            profile.demo_login_enabled && import.meta.env.VITE_ENABLE_DEMO_LOGIN !== "false",
          );
        }
      })
      .catch(() => {
        // 保持默认（显示注册入口）；端点不可达时登录页本身也无法工作。
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function submitLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await login(username, password);
      if (result.mustChangePassword) {
        // The dedicated page survives refresh and asks for the current
        // password again if this in-memory value is lost.
        navigate("/auth/change-password", {
          state: { currentPassword: password },
        });
        return;
      }
      navigate(returnToAfterLogin(result.workspaceId), { replace: true });
    } catch (reason) {
      setError(authErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function submitDemoLogin() {
    setBusy(true);
    setError("");
    try {
      const result = await demoLogin();
      if (result.mustChangePassword) {
        navigate("/auth/change-password");
        return;
      }
      navigate(returnToAfterLogin(result.workspaceId), { replace: true });
    } catch (reason) {
      setError(authErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function submitRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    if (password !== passwordConfirmation) {
      setError(tx("两次输入的密码不一致", "Passwords do not match"));
      setBusy(false);
      return;
    }
    const violations = passwordRuleViolations(password, username);
    if (violations.length > 0) {
      setError(violations[0]);
      setBusy(false);
      return;
    }
    try {
      const result = await register({
        username,
        email: email || undefined,
        display_name: displayName,
        password,
      });
      navigate(`/w/${result.workspaceId}`);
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
        <div className="auth-brand justify-between">
          <div className="flex items-center gap-2.5">
            <ProductMark className="brand__mark" />
            <strong>LearnGraph</strong>
          </div>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-full border border-border/70 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={() => setPreference(locale === "en-US" ? "zh-CN" : "en-US")}
            title={preference === "system" ? tx("当前跟随系统语言，点击切换", "Following system language, click to switch") : tx("切换语言", "Switch language")}
          >
            <Globe className="size-3.5" aria-hidden="true" />
            <span>{locale === "en-US" ? translateUi("中文", "Chinese") : "English"}</span>
          </button>
        </div>
        {registerMode ? (
          <form onSubmit={submitRegister}>
            <div className="eyebrow">
              <UserRound aria-hidden="true" /> {tx("创建你的学习空间", "Create your learning space")}
            </div>
            <h1 id="auth-title">{tx("注册 LearnGraph", "Sign up for LearnGraph")}</h1>
            <p className="form-intro">
              {needsInitialAdminSetup
                ? tx("首个成功注册的账户将成为系统管理员。", "The first account registered becomes the system administrator.")
                : tx("注册后会自动创建个人工作区，完成后直接进入学习空间。", "A personal workspace is created automatically after registration.")}
            </p>
            <div className="field-stack">
              <Label htmlFor="display-name">{tx("显示名称", "Display name")}</Label>
              <div className="field-with-icon">
                <UserRound aria-hidden="true" />
                <Input
                  autoComplete="name"
                  id="display-name"
                  onChange={(event) => setDisplayName(event.target.value)}
                  required
                  value={displayName}
                />
              </div>
            </div>
            <div className="field-stack">
              <Label htmlFor="register-username">{tx("用户名", "Username")}</Label>
              <div className="field-with-icon">
                <UserRound aria-hidden="true" />
                <Input
                  autoComplete="username"
                  id="register-username"
                  minLength={3}
                  onChange={(event) => setUsername(event.target.value)}
                  required
                  value={username}
                />
              </div>
            </div>
            <div className="field-stack">
              <Label htmlFor="register-email">{tx("邮箱（可选）", "Email (optional)")}</Label>
              <Input
                autoComplete="email"
                id="register-email"
                onChange={(event) => setEmail(event.target.value)}
                type="email"
                value={email}
              />
            </div>
            <div className="field-stack">
              <Label htmlFor="register-password">{tx("密码", "Password")}</Label>
              <div className="field-with-icon">
                <KeyRound aria-hidden="true" />
                <Input
                  aria-describedby="register-password-hint"
                  autoComplete="new-password"
                  id="register-password"
                  minLength={8}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  type="password"
                  value={password}
                />
              </div>
              <p className="form-intro" id="register-password-hint">
                {getPasswordRuleSummary()}
              </p>
            </div>
            <div className="field-stack">
              <Label htmlFor="register-password-confirmation">{tx("确认密码", "Confirm password")}</Label>
              <Input
                autoComplete="new-password"
                id="register-password-confirmation"
                minLength={8}
                onChange={(event) => setPasswordConfirmation(event.target.value)}
                required
                type="password"
                value={passwordConfirmation}
              />
            </div>
            {error && <div className="form-error" role="alert">{error}</div>}
            <Button className="auth-submit" disabled={busy} type="submit">
              {busy ? tx("正在创建…", "Creating…") : tx("注册并开始学习", "Sign up and start learning")}
              <ArrowRight aria-hidden="true" />
            </Button>
            <Button
              className="auth-demo"
              disabled={busy}
              onClick={() => {
                setRegisterMode(false);
                setError("");
              }}
              type="button"
              variant="ghost"
            >
              {tx("已有账号？返回登录", "Already have an account? Sign in")}
            </Button>
          </form>
        ) : (
          <form onSubmit={submitLogin}>
            <div className="eyebrow">
              <LockKeyhole aria-hidden="true" /> {tx("账号安全登录", "Secure sign-in")}
            </div>
            <h1 id="auth-title">{tx("继续学习", "Welcome back")}</h1>
            <p className="form-intro">
              {tx("登录会创建可查看、可单独吊销的服务端会话。", "Signing in creates a server-side session you can inspect and revoke anytime.")}
            </p>
            <div className="field-stack">
              <Label htmlFor="username">{tx("邮箱或用户名", "Email or username")}</Label>
              <div className="field-with-icon">
                <UserRound aria-hidden="true" />
                <Input
                  autoComplete="username"
                  autoFocus
                  id="username"
                  onChange={(event) => setUsername(event.target.value)}
                  required
                  value={username}
                />
              </div>
            </div>
            <div className="field-stack">
              <Label htmlFor="password">{tx("密码", "Password")}</Label>
              <div className="field-with-icon">
                <KeyRound aria-hidden="true" />
                <Input
                  autoComplete="current-password"
                  id="password"
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  type="password"
                  value={password}
                />
              </div>
            </div>
            {error && (
              <div className="form-error" role="alert">
                {error}
              </div>
            )}
            <Button className="auth-submit auth-login-submit" disabled={busy} type="submit">
              {busy ? tx("正在验证…", "Signing in…") : tx("登录", "Sign in")}
              <ArrowRight aria-hidden="true" />
            </Button>
            {demoLoginEnabled && (
              <Button
                className="auth-demo"
                disabled={busy}
                onClick={submitDemoLogin}
                type="button"
                variant="outline"
              >
                <Sparkles />
                {tx("试用 Demo", "Try Demo")}
              </Button>
            )}
            {registrationEnabled && (
              <Button
                className="auth-demo"
                disabled={busy}
                onClick={() => {
                  setRegisterMode(true);
                  setError("");
                  setPassword("");
                  setPasswordConfirmation("");
                }}
                type="button"
                variant="outline"
              >
                {tx("创建新账号", "Create an account")}
              </Button>
            )}
            <p className="login-footnote">{tx("本地优先 · API", "Local-first · API")} {apiClient.baseUrl}</p>
          </form>
        )}
        {!isNativeApp() && !registerMode ? (
          <details className="mt-4 border-t pt-3">
            <summary className="cursor-pointer text-sm text-muted-foreground">{tx("连接手机 App", "Connect mobile app")}</summary>
            <div className="mt-3"><ConnectQrCode size={140} /></div>
          </details>
        ) : null}
      </section>
    </main>
  );
}
