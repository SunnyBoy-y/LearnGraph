import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GitCompareArrows } from "lucide-react";
import { useParams } from "react-router-dom";
import { toast } from '@/lib/notifications';
import {
  confirmCompositeDraft,
  createCompositeDraft,
  listMessageVersions,
  listSessionMessages,
} from "@/api";
import { PageFrame, PageIntro, SectionHeading, StatePill, Surface } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { workspaceQueryKey } from "@/lib/query-keys";

export function VersionsPage() {
  useUiLocale();
  const { sessionId = "", workspaceId = "" } = useParams();
  const queryClient = useQueryClient();
  const [messageId, setMessageId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [draftId, setDraftId] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const messages = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "messages", sessionId),
    queryFn: () => listSessionMessages(sessionId, { limit: 100, compact: false }),
    enabled: Boolean(sessionId),
    gcTime: 15_000,
  });
  const assistants = (messages.data ?? []).filter(
    (item) => item.role === "assistant",
  );
  const targetId = messageId || assistants.at(-1)?.id || "";
  const versions = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "message-versions", sessionId, targetId),
    queryFn: () => listMessageVersions(sessionId, targetId),
    enabled: Boolean(targetId),
  });
  const create = useMutation({
    mutationFn: () => createCompositeDraft(targetId, selected),
    onSuccess: (draft) => {
      setDraftId(draft.id);
      setDraftContent(draft.content);
    },
    onError: (error) => toast.error(error),
  });
  const confirm = useMutation({
    mutationFn: () => confirmCompositeDraft(draftId),
    onSuccess: () => {
      toast.success(translateUi("合并版本已保存并设为当前版本", "Merged version saved and set as current"));
      setDraftId("");
      setSelected([]);
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) });
      void versions.refetch();
    },
    onError: (error) => toast.error(error),
  });
  return (
    <PageFrame>
      <PageIntro
        description={translateUi("查看已有历史版本和手动创建的分支。重新生成会替换当前回答，编辑重发会留在原会话。", "Review saved historical versions and manually created branches. Regeneration replaces the current answer; editing and resending stays in the same conversation.")}
        eyebrow="Session history"
        title={translateUi("会话分支与版本对比", "Branches & version comparison")}
      />
      <Surface className="p-5">
        <SectionHeading title={translateUi("选择助手消息", "Select assistant message")} />
        <Select
          onValueChange={(value) => {
            setMessageId(value);
            setSelected([]);
          }}
          value={targetId}
        >
          <SelectTrigger className="mt-4">
            <SelectValue placeholder={translateUi("选择消息", "Select message")} />
          </SelectTrigger>
          <SelectContent>
            {assistants.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.content.slice(0, 80) || item.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Surface>
      <Surface className="p-5">
        <SectionHeading
          action={
            <Button
              disabled={selected.length < 2 || create.isPending}
              onClick={() => create.mutate()}
              size="sm"
            >
              <GitCompareArrows className="size-4" />
              {translateUi("合并所选版本", "Merge selected versions")}
            </Button>
          }
          title={translateUi("真实版本", "Saved versions")}
        />
        {versions.data?.length ? (
          <label className="mt-4 flex w-fit cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              checked={versions.data.every((version) => selected.includes(version.id))
                ? true
                : versions.data.some((version) => selected.includes(version.id)) ? "indeterminate" : false}
              onCheckedChange={(checked) =>
                setSelected(checked === true ? (versions.data ?? []).map((version) => version.id) : [])
              }
            />
            {translateUi("全选版本", "Select all versions")}
          </label>
        ) : null}
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          {versions.data?.map((version) => (
            <label className="rounded-xl border p-4" key={version.id}>
              <div className="flex items-center gap-3">
                <Checkbox
                  checked={selected.includes(version.id)}
                  onCheckedChange={(checked) =>
                    setSelected((current) =>
                      checked === true
                        ? [...current, version.id]
                        : current.filter((id) => id !== version.id),
                    )
                  }
                />
                <p className="text-sm font-semibold">v{version.version}</p>
                <StatePill label={version.status} status={version.status} />
              </div>
              <div className="mt-4 font-mono text-xs text-muted-foreground">
                {String(version.provider_trace.provider_id ?? "unknown")} ·{" "}
                {version.id}
              </div>
            </label>
          ))}
        </div>
        {!versions.data?.length ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {translateUi("该消息还没有可比较版本。", "This message has no versions to compare yet.")}
          </p>
        ) : null}
      </Surface>
      <Dialog
        onOpenChange={(open) => {
          if (!open) setDraftId("");
        }}
        open={Boolean(draftId)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{translateUi("确认合并后的新版本", "Confirm merged version")}</DialogTitle>
            <DialogDescription>
              {translateUi("来源版本会永久保留；确认后新版本自动成为当前展示版本。", "Source versions will be preserved. The new version becomes current after confirmation.")}
            </DialogDescription>
          </DialogHeader>
          <Textarea className="min-h-64" readOnly value={draftContent} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setDraftId("")} variant="outline">
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={confirm.isPending}
              onClick={() => confirm.mutate()}
            >
              {confirm.isPending ? translateUi("保存中…", "Saving…") : translateUi("确认并设为当前版本", "Confirm and set as current")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </PageFrame>
  );
}
