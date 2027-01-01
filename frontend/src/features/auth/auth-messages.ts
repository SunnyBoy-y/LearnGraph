import { ApiError } from "@/api/client";
import { tx } from "@/lib/i18n";

/**
 * Maps backend auth errors to user-facing Chinese messages. The server keeps
 * English messages for logs; the UI should not leak implementation wording.
 */
export function authErrorMessage(
  reason: unknown,
  fallback = tx("无法连接 LearnGraph 后端，请确认 API 已启动。", "Unable to reach LearnGraph backend. Please verify the API is running."),
): string {
  if (reason instanceof ApiError) {
    switch (reason.code) {
      case "invalid_credentials":
        return tx("用户名或密码错误。", "Invalid username or password.");
      case "account_temporarily_locked":
        return tx("登录失败次数过多，账户已临时锁定，请稍后再试。", "Too many failed sign-in attempts. Your account is temporarily locked.");
      case "identity_conflict":
        return tx("用户名或邮箱已被使用。", "Username or email is already in use.");
      case "weak_password":
        return tx("密码不符合要求，请检查下方规则后重试。", "Password does not meet requirements. Check the rules below and try again.");
      case "password_unchanged":
        return tx("新密码不能与当前密码相同。", "New password must be different from your current password.");
      case "admin_password_invalid":
        return tx("管理员密码不正确，请重新输入。", "Your administrator password is incorrect. Try again.");
      case "temporary_password_reused":
        return tx("请使用不同于现有密码的临时密码。", "Choose a different temporary password.");
      case "reset_rate_limited":
        return tx("重置尝试过多，请稍后再试。", "Too many reset attempts. Try again later.");
      case "credentials_changed":
        return tx("密码刚刚发生变更，请重新确认后再试。", "Credentials changed. Please review and try again.");
      case "demo_auth_disabled":
        return tx("演示登录当前未启用。", "Demo sign-in is currently disabled.");
      case "network_error":
        return tx("网络连接失败，请检查网络后重试。", "Network connection failed. Please check your connection and try again.");
      case "auth_session_not_found":
      case "unauthorized":
        return tx("登录状态已失效，请重新登录。", "Your session has expired. Please sign in again.");
      default:
        if (reason.status === 401) return tx("用户名或密码错误。", "Invalid username or password.");
        if (reason.status === 403) return tx("没有权限执行此操作。", "You do not have permission to perform this action.");
        if (reason.status === 404) return tx("请求的资源不存在。", "The requested resource was not found.");
        if (reason.status >= 500) return tx("服务暂时不可用，请稍后再试。", "Service is temporarily unavailable. Please try again later.");
        return reason.message;
    }
  }
  if (reason instanceof Error) return reason.message;
  return fallback;
}

export function getSessionExpiredMessage(): string {
  return tx("登录状态已失效，请重新登录。", "Your session has expired. Please sign in again.");
}

export const SESSION_EXPIRED_MESSAGE = "登录状态已失效，请重新登录。";
