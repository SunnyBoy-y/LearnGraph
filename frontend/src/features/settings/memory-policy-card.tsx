import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, BookOpen, Brain, ChevronDown, ChevronUp, History } from "lucide-react";
import { getMemoryPolicy, updateMemoryPolicy } from "@/api/memory";
import {
  StreamSettingsCard,
  StreamSettingsFooter,
  StreamSettingsHeader,
  StreamSettingsMatrix,
  StreamSettingsMatrixRow,
  StreamSettingsScopeGroup,
  StreamSettingsSwitchCell,
} from "@/components/chat/stream-settings-card";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/features/auth/auth-context-value";
import { workspaceQueryKey } from "@/lib/query-keys";
import { sessionDetailKey } from "@/lib/session-queries";
import type { MemoryPolicy, MemoryPolicyUpdateRequest } from "@/types/memory";

const FIELDS = [
  "workspace_enabled",
  "workspace_recall_enabled",
  "workspace_learning_enabled",
  "session_enabled",
  "session_recall_enabled",
  "session_learning_enabled",
] as const;
type Field = (typeof FIELDS)[number];
type Scope = "session" | "workspace";
export type MemoryPolicyIntent = "enable" | "disable" | "configure";

const POLICY_INFO = "会话的召回和学习只有在工作区允许、且两级总开关均开启时才生效。关闭上级开关不会清除下级已保存偏好。";

function readField(policy: MemoryPolicy, field: Field): boolean {
  const value = policy[field];
  if (typeof value === "boolean") return value;
  return field.includes("recall") || field.includes("learning");
}

function effectiveSummary(policy: MemoryPolicy): { text: string; tone: "success" | "muted" } {
  if (!policy.workspace_enabled) {
    return { text: "工作区已关闭记忆", tone: "muted" };
  }
  const effective = policy.effective_enabled ?? Boolean(policy.workspace_enabled && policy.session_enabled);
  if (effective) {
    return { text: "当前会话已启用记忆", tone: "success" };
  }
  return { text: "当前会话已关闭记忆", tone: "muted" };
}

export function MemoryPolicyCard({
  sessionId,
  intent,
}: {
  sessionId: string;
  intent?: MemoryPolicyIntent;
}) {
  useUiLocale();
  const { workspaceId, effectivePermissions } = useAuth();
  const client = useQueryClient();
  const key = workspaceQueryKey(workspaceId, "memory-policy", sessionId);
  const policy = useQuery({
    queryKey: key,
    queryFn: () => getMemoryPolicy(sessionId, { headers: { "X-Workspace-ID": workspaceId } }),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });

  const [expanded, setExpanded] = useState(intent === "configure");
  const [scope, setScope] = useState<Scope>("session");
  const [lockedAction, setLockedAction] = useState<"enable" | "disable" | null>(
    intent === "enable" || intent === "disable" ? intent : null,
  );
  const [draft, setDraft] = useState<Partial<Record<Field, boolean>>>({});
  const [savedNotice, setSavedNotice] = useState(false);
  const lastPatchRef = useRef<MemoryPolicyUpdateRequest | null>(null);

  const save = useMutation({
    mutationFn: (patch: MemoryPolicyUpdateRequest) =>
      updateMemoryPolicy(policy.data?.policy_version === undefined ? patch : { ...patch, policy_version: policy.data.policy_version }, { headers: { "X-Workspace-ID": workspaceId } }),
    onError: () => client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "memory-policy") }),
    onSuccess: async (result) => {
      if (result.workspace_id !== workspaceId) return;
      if (result.session_id === sessionId) client.setQueryData<MemoryPolicy>(key, previous => (previous?.policy_version ?? 0) > (result.policy_version ?? 0) ? previous : result);
      setDraft({});
      setSavedNotice(true);
      await Promise.all([
        client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "memory-policy") }),
        client.invalidateQueries({ queryKey: sessionDetailKey(workspaceId, sessionId) }),
      ]);
    },
  });

  if (policy.isPending) {
    return (
      <StreamSettingsCard ariaLabel="记忆策略">
        <StreamSettingsHeader icon={Brain} title="记忆设置" description="正在读取当前记忆策略…" />
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          正在读取记忆策略…
        </p>
      </StreamSettingsCard>
    );
  }

  if (policy.isError) {
    return (
      <StreamSettingsCard ariaLabel="记忆策略">
        <StreamSettingsHeader icon={Brain} title="记忆设置" description="管理 AI 对历史记忆的使用与学习。" />
        <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-xs text-destructive">
          <span>{policy.error.message}</span>
          <Button size="xs" variant="outline" type="button" onClick={() => void policy.refetch()}>
            {translateUi("重试", "Retry")}
          </Button>
        </div>
      </StreamSettingsCard>
    );
  }

  const canManage = effectivePermissions.includes("workspace.manage");
  const canWrite = canManage || effectivePermissions.includes("workspace.write");
  const current = policy.data;
  const summary = effectiveSummary(current);

  function valueOf(field: Field): boolean {
    return draft[field] ?? readField(current, field);
  }

  function submitPatch(patch: MemoryPolicyUpdateRequest) {
    lastPatchRef.current = patch;
    setSavedNotice(false);
    save.mutate(patch);
  }

  function retrySave() {
    if (lastPatchRef.current) {
      save.mutate(lastPatchRef.current);
    }
  }

  if (!expanded) {
    const effectiveEnabled = current.effective_enabled ?? Boolean(current.workspace_enabled && current.session_enabled);
    const action: "enable" | "disable" = lockedAction ?? (effectiveEnabled ? "disable" : "enable");
    const desired = action === "enable";
    const activeScope: Scope = !canWrite && canManage ? "workspace" : scope;
    const targetField: Field = activeScope === "workspace" ? "workspace_enabled" : "session_enabled";
    const targetEditable = activeScope === "workspace" ? canManage : canWrite;
    const alreadyMatches = readField(current, targetField) === desired;

    const workspaceBlocked = desired && activeScope === "session" && !current.workspace_enabled;
    const sessionIsolatedHint =
      desired && activeScope === "workspace" && current.session_enabled === false;

    const simplePatch: MemoryPolicyUpdateRequest | null =
      !targetEditable || alreadyMatches
        ? null
        : activeScope === "workspace"
          ? { workspace_enabled: desired }
          : { session_id: sessionId, session_enabled: desired };

    let footerStatus = "确认后生效";
    let footerTone: "muted" | "success" | "warning" = "muted";
    if (save.isPending) {
      footerStatus = translateUi("正在保存…", "Saving…");
    } else if (savedNotice) {
      footerStatus = `已保存 · ${summary.text}`;
      footerTone = summary.tone;
    } else if (!canWrite && !canManage) {
      footerStatus = "当前权限仅可查看";
    } else if (workspaceBlocked) {
      footerStatus = canManage ? "工作区当前已关闭记忆" : "需管理员先开启工作区记忆";
      footerTone = "warning";
    } else if (alreadyMatches) {
      footerStatus = summary.text;
      footerTone = summary.tone;
    }

    const primaryLabel = save.isPending
      ? translateUi("保存中…", "Saving…")
      : desired
        ? "启用记忆"
        : "关闭记忆";

    return (
      <StreamSettingsCard ariaLabel="记忆策略">
        <StreamSettingsHeader
          icon={Brain}
          iconVariant="badge"
          title={desired ? "启用记忆" : "关闭记忆"}
          description={
            desired
              ? "让 AI 记住有价值的信息，并用于后续对话。"
              : "暂停 AI 使用历史记忆或从对话中积累新记忆。"
          }
          infoTooltip={POLICY_INFO}
        />

        <StreamSettingsScopeGroup
          ariaLabel="应用范围"
          value={activeScope}
          disabled={save.isPending}
          onValueChange={(next) => {
            save.reset();
            setSavedNotice(false);
            setScope(next);
          }}
          options={[
            {
              value: "session",
              label: "仅当前会话",
              description: "只调整本会话的记忆策略",
              disabled: !canWrite,
              disabledReason: "当前权限仅可查看",
            },
            {
              value: "workspace",
              label: "整个工作区",
              description: "调整工作区的默认记忆策略",
              disabled: !canManage,
              disabledReason: "需要工作区管理权限",
            },
          ]}
        />

        {workspaceBlocked && (
          <p
            role="note"
            className="mt-3 flex items-start gap-2 text-xs leading-5 text-amber-700 dark:text-amber-400"
          >
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {canManage
                ? "工作区当前已关闭记忆，仅开启当前会话不会立即生效；如需生效请选择「整个工作区」或展开高级记忆策略。"
                : "工作区已关闭记忆功能，需要工作区管理员开启后才能在当前会话生效。"}
            </span>
          </p>
        )}

        {sessionIsolatedHint && (
          <p role="note" className="mt-3 text-xs leading-5 text-muted-foreground">
            当前会话已单独关闭记忆；开启工作区默认策略后，如需在本会话生效可在高级记忆策略中开启。
          </p>
        )}

        <div className="mt-3">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              save.reset();
              setExpanded(true);
            }}
          >
            <span>高级记忆策略</span>
            <ChevronDown aria-hidden="true" className="size-3.5" />
          </button>
        </div>

        <StreamSettingsFooter
          status={footerStatus}
          statusTone={footerTone}
          errorMessage={save.isError ? save.error.message : undefined}
          onRetry={save.isError ? retrySave : undefined}
          retryDisabled={save.isPending}
          primaryLabel={primaryLabel}
          primaryDisabled={!simplePatch || save.isPending}
          onPrimaryClick={() => {
            if (!simplePatch) return;
            setLockedAction(action);
            submitPatch(simplePatch);
          }}
        />
      </StreamSettingsCard>
    );
  }

  const workspaceEnabled = valueOf("workspace_enabled");
  const workspaceRecall = valueOf("workspace_recall_enabled");
  const workspaceLearning = valueOf("workspace_learning_enabled");
  const sessionEnabled = valueOf("session_enabled");

  const matrixChanges = FIELDS.filter(
    (field) =>
      draft[field] !== undefined &&
      draft[field] !== readField(current, field) &&
      (field.startsWith("workspace_") ? canManage : canWrite),
  );

  function toggleField(field: Field, next: boolean) {
    save.reset();
    setSavedNotice(false);
    setDraft((previous) => ({ ...previous, [field]: next }));
  }

  function submitMatrix() {
    if (!matrixChanges.length) return;
    const patch: MemoryPolicyUpdateRequest = {};
    for (const field of matrixChanges) {
      patch[field] = draft[field];
    }
    if (matrixChanges.some((field) => field.startsWith("session_"))) {
      patch.session_id = sessionId;
    }
    submitPatch(patch);
  }

  const workspaceDisabledReason = !canManage ? "需要工作区管理权限" : undefined;
  const workspaceSubReason = !canManage
    ? "需要工作区管理权限"
    : !workspaceEnabled
      ? "请先开启工作区「启用记忆」"
      : undefined;

  const sessionEnableReason = !canWrite
    ? "当前权限仅可查看"
    : !workspaceEnabled
      ? "工作区已关闭记忆功能，当前会话设置暂不生效"
      : undefined;

  const sessionRecallReason = !canWrite
    ? "当前权限仅可查看"
    : !workspaceEnabled
      ? "工作区已关闭记忆功能"
      : !workspaceRecall
        ? "工作区已关闭「召回记忆」"
        : !sessionEnabled
          ? "请先开启当前会话「启用记忆」"
          : undefined;

  const sessionLearningReason = !canWrite
    ? "当前权限仅可查看"
    : !workspaceEnabled
      ? "工作区已关闭记忆功能"
      : !workspaceLearning
        ? "工作区已关闭「学习记忆」"
        : !sessionEnabled
          ? "请先开启当前会话「启用记忆」"
          : undefined;

  let matrixStatus = summary.text;
  let matrixTone: "muted" | "success" | "warning" = summary.tone;
  if (save.isPending) {
    matrixStatus = translateUi("正在保存…", "Saving…");
    matrixTone = "muted";
  } else if (matrixChanges.length > 0) {
    matrixStatus = `有 ${matrixChanges.length} 项未保存更改`;
    matrixTone = "muted";
  } else if (savedNotice) {
    matrixStatus = `已保存 · ${summary.text}`;
    matrixTone = summary.tone;
  }

  return (
    <StreamSettingsCard ariaLabel="记忆策略">
      <StreamSettingsHeader
        icon={Brain}
        title="记忆设置"
        description="管理 AI 对历史记忆的使用与学习。"
        infoTooltip={POLICY_INFO}
        action={
          intent !== "configure" ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-muted-foreground"
              onClick={() => {
                save.reset();
                setExpanded(false);
              }}
            >
              简洁模式
              <ChevronUp aria-hidden="true" className="size-3.5" />
            </Button>
          ) : undefined
        }
      />

      <StreamSettingsMatrix columns={[translateUi("工作区", "Workspace"), translateUi("当前会话", "Current conversation")]}>
        <StreamSettingsMatrixRow
          icon={Brain}
          title="启用记忆"
          description="控制记忆功能是否可用"
        >
          <StreamSettingsSwitchCell
            ariaLabel="工作区 启用记忆"
            columnLabel={translateUi("工作区", "Workspace")}
            checked={workspaceEnabled}
            disabled={!canManage || save.isPending}
            disabledReason={workspaceDisabledReason}
            onCheckedChange={(next) => toggleField("workspace_enabled", next)}
          />
          <StreamSettingsSwitchCell
            ariaLabel="当前会话 启用记忆"
            columnLabel={translateUi("当前会话", "Current conversation")}
            checked={sessionEnabled}
            disabled={!canWrite || !workspaceEnabled || save.isPending}
            disabledReason={sessionEnableReason}
            onCheckedChange={(next) => toggleField("session_enabled", next)}
          />
        </StreamSettingsMatrixRow>

        <StreamSettingsMatrixRow
          icon={History}
          title="召回记忆"
          description="使用已有记忆辅助回答"
        >
          <StreamSettingsSwitchCell
            ariaLabel="工作区 召回记忆"
            columnLabel={translateUi("工作区", "Workspace")}
            checked={workspaceRecall}
            disabled={!canManage || !workspaceEnabled || save.isPending}
            disabledReason={workspaceSubReason}
            onCheckedChange={(next) => toggleField("workspace_recall_enabled", next)}
          />
          <StreamSettingsSwitchCell
            ariaLabel="当前会话 召回记忆"
            columnLabel={translateUi("当前会话", "Current conversation")}
            checked={valueOf("session_recall_enabled")}
            disabled={!canWrite || !workspaceEnabled || !workspaceRecall || !sessionEnabled || save.isPending}
            disabledReason={sessionRecallReason}
            onCheckedChange={(next) => toggleField("session_recall_enabled", next)}
          />
        </StreamSettingsMatrixRow>

        <StreamSettingsMatrixRow
          icon={BookOpen}
          title={translateUi("学习记忆", "Learning memory")}
          description="从当前对话积累新记忆"
        >
          <StreamSettingsSwitchCell
            ariaLabel="工作区 学习记忆"
            columnLabel={translateUi("工作区", "Workspace")}
            checked={workspaceLearning}
            disabled={!canManage || !workspaceEnabled || save.isPending}
            disabledReason={workspaceSubReason}
            onCheckedChange={(next) => toggleField("workspace_learning_enabled", next)}
          />
          <StreamSettingsSwitchCell
            ariaLabel="当前会话 学习记忆"
            columnLabel={translateUi("当前会话", "Current conversation")}
            checked={valueOf("session_learning_enabled")}
            disabled={!canWrite || !workspaceEnabled || !workspaceLearning || !sessionEnabled || save.isPending}
            disabledReason={sessionLearningReason}
            onCheckedChange={(next) => toggleField("session_learning_enabled", next)}
          />
        </StreamSettingsMatrixRow>
      </StreamSettingsMatrix>

      <StreamSettingsFooter
        status={matrixStatus}
        statusTone={matrixTone}
        errorMessage={save.isError ? save.error.message : undefined}
        onRetry={save.isError ? retrySave : undefined}
        retryDisabled={save.isPending}
        primaryLabel={save.isPending ? translateUi("保存中…", "Saving…") : "保存设置"}
        primaryDisabled={!matrixChanges.length || save.isPending}
        onPrimaryClick={submitMatrix}
      />
    </StreamSettingsCard>
  );
}
