import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getMemoryPolicy, updateMemoryPolicy } from "@/api/memory";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { renderWithProviders } from "@/test/render";
import type { MemoryPolicy } from "@/types/memory";
import { MemoryPolicyCard, type MemoryPolicyIntent } from "./memory-policy-card";

vi.mock("@/api/memory", () => ({
  getMemoryPolicy: vi.fn(),
  updateMemoryPolicy: vi.fn(),
}));

let serverPolicy: MemoryPolicy;

function makePolicy(overrides: Partial<MemoryPolicy> = {}): MemoryPolicy {
  const workspace_enabled = overrides.workspace_enabled ?? true;
  const session_enabled = overrides.session_enabled ?? false;
  const workspace_recall_enabled = overrides.workspace_recall_enabled ?? true;
  const workspace_learning_enabled = overrides.workspace_learning_enabled ?? true;
  const session_recall_enabled = overrides.session_recall_enabled ?? true;
  const session_learning_enabled = overrides.session_learning_enabled ?? true;
  return {
    ...overrides,
    workspace_id: "ws-1",
    session_id: "sess-1",
    workspace_enabled,
    workspace_recall_enabled,
    workspace_learning_enabled,
    session_enabled,
    session_recall_enabled,
    session_learning_enabled,
    effective_enabled: Boolean(workspace_enabled && session_enabled),
    effective_recall_enabled: Boolean(workspace_enabled && session_enabled && workspace_recall_enabled && session_recall_enabled),
    effective_learning_enabled: Boolean(workspace_enabled && session_enabled && workspace_learning_enabled && session_learning_enabled),
  };
}

function renderCard({
  permissions = ["workspace.manage", "workspace.write"],
  intent,
}: {
  permissions?: string[];
  intent?: MemoryPolicyIntent;
} = {}) {
  return renderWithProviders(
    <AuthContext.Provider
      value={{ workspaceId: "ws-1", userId: "u-1", effectivePermissions: permissions } as AuthContextValue}
    >
      <MemoryPolicyCard sessionId="sess-1" intent={intent} />
    </AuthContext.Provider>,
  );
}

beforeEach(() => {
  serverPolicy = makePolicy();
  vi.mocked(getMemoryPolicy).mockImplementation(async () => ({ ...serverPolicy }));
  vi.mocked(updateMemoryPolicy).mockImplementation(async (patch) => {
    serverPolicy = makePolicy({ ...serverPolicy, ...patch });
    return { ...serverPolicy };
  });
});

describe("MemoryPolicyCard", () => {
  it("defaults to simplified mode and enables current session only after confirmation", async () => {
    const user = userEvent.setup();
    renderCard({ intent: "enable" });

    expect(await screen.findByRole("heading", { name: "启用记忆" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "当前会话 学习记忆" })).not.toBeInTheDocument();
    expect(updateMemoryPolicy).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "启用记忆" }));
    await waitFor(() =>
      expect(updateMemoryPolicy).toHaveBeenCalledWith(
        { session_id: "sess-1", session_enabled: true },
        { headers: { "X-Workspace-ID": "ws-1" } },
      ),
    );
    expect(await screen.findByText("已保存 · 当前会话已启用记忆")).toBeInTheDocument();
  });

  it("warns about workspace restriction instead of silently enabling workspace memory", async () => {
    const user = userEvent.setup();
    serverPolicy = makePolicy({ workspace_enabled: false, session_enabled: false });
    renderCard({ intent: "enable" });

    expect(await screen.findByRole("note")).toHaveTextContent(/工作区当前已关闭记忆/);
    await user.click(screen.getByRole("button", { name: "启用记忆" }));
    await waitFor(() =>
      expect(updateMemoryPolicy).toHaveBeenCalledWith(
        { session_id: "sess-1", session_enabled: true },
        { headers: { "X-Workspace-ID": "ws-1" } },
      ),
    );
    expect(serverPolicy.workspace_enabled).toBe(false);
  });

  it("expands to matrix mode, enforces hierarchy without mutating child preferences, and saves", async () => {
    const user = userEvent.setup();
    serverPolicy = makePolicy({ workspace_enabled: true, session_enabled: true });
    renderCard();

    await user.click(await screen.findByRole("button", { name: "高级记忆策略" }));
    expect(screen.getByRole("heading", { name: "记忆设置" })).toBeInTheDocument();

    const wsEnable = screen.getByRole("switch", { name: "工作区 启用记忆" });
    const sessionEnable = screen.getByRole("switch", { name: "当前会话 启用记忆" });
    const sessionLearning = screen.getByRole("switch", { name: "当前会话 学习记忆" });

    expect(sessionEnable).toBeChecked();
    expect(sessionLearning).toBeChecked();

    await user.click(wsEnable);
    expect(wsEnable).not.toBeChecked();
    expect(sessionEnable).toBeDisabled();
    expect(sessionEnable).toBeChecked();
    expect(sessionLearning).toBeDisabled();
    expect(sessionLearning).toBeChecked();

    await user.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() =>
      expect(updateMemoryPolicy).toHaveBeenCalledWith(
        { workspace_enabled: false },
        { headers: { "X-Workspace-ID": "ws-1" } },
      ),
    );
    expect(await screen.findByText("已保存 · 工作区已关闭记忆")).toBeInTheDocument();
  });

  it("preserves unsaved edits and provides retry when saving fails", async () => {
    const user = userEvent.setup();
    serverPolicy = makePolicy({ workspace_enabled: true, session_enabled: true });
    vi.mocked(updateMemoryPolicy)
      .mockRejectedValueOnce(new Error("网络异常，保存失败"))
      .mockImplementationOnce(async (patch) => {
        serverPolicy = makePolicy({ ...serverPolicy, ...patch });
        return { ...serverPolicy };
      });

    renderCard({ intent: "configure" });
    const sessionLearning = await screen.findByRole("switch", { name: "当前会话 学习记忆" });
    await user.click(sessionLearning);
    expect(sessionLearning).not.toBeChecked();

    await user.click(screen.getByRole("button", { name: "保存设置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("网络异常，保存失败");
    expect(sessionLearning).not.toBeChecked();

    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("已保存 · 当前会话已启用记忆")).toBeInTheDocument();
    expect(serverPolicy.session_learning_enabled).toBe(false);
  });

  it("respects workspace.write permission by disabling workspace switches and scope", async () => {
    const user = userEvent.setup();
    serverPolicy = makePolicy({ workspace_enabled: true, session_enabled: false });
    renderCard({ permissions: ["workspace.write"], intent: "enable" });

    expect(await screen.findByRole("radio", { name: /整个工作区/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "高级记忆策略" }));
    expect(screen.getByRole("switch", { name: "工作区 启用记忆" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "当前会话 启用记忆" })).toBeEnabled();
  });
});
