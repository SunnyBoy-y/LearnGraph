import { tx } from "@/lib/i18n";

export const PASSWORD_RULE_SUMMARY =
  "密码需至少 8 个字符，且同时包含字母和数字。";

export function getPasswordRuleSummary(): string {
  return tx(
    "密码需至少 8 个字符，且同时包含字母和数字。",
    "Password must be at least 8 characters and include both letters and numbers.",
  );
}

/**
 * Mirrors the backend password policy in auth.py so users see the rules before
 * submitting and do not discover them from a 422 response.
 */
export function passwordRuleViolations(
  password: string,
  _username = "",
): string[] {
  const violations: string[] = [];
  if (password.length < 8) {
    violations.push(tx("密码至少需要 8 个字符。", "Password must be at least 8 characters."));
  }
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    violations.push(tx("密码需要同时包含字母和数字。", "Password must include both letters and numbers."));
  }
  return violations;
}

export function passwordMeetsRules(password: string, username = ""): boolean {
  return passwordRuleViolations(password, username).length === 0;
}
