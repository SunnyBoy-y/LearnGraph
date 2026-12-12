import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMutation } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { toast } from '@/lib/notifications';

import { createSandboxDestructiveGrant } from "@/api/control";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export type SandboxAuthRequest = {
  chatSessionId: string;
  paths: string[];
  action?: string;
  message?: string;
  sandboxSessionId: string;
  commandIntentDigest: string;
};

export function SandboxAuthDialog({
  request,
  onClose,
  onGranted,
}: {
  request: SandboxAuthRequest | null;
  onClose: () => void;
  onGranted?: () => void;
}) {
  useUiLocale();
  const grant = useMutation({
    mutationFn: async () => {
      if (!request) throw new Error("missing request");
      // Grant the common parent prefix for listed paths (MVP: each path).
      const results = [];
      for (const path of request.paths) {
        results.push(
          await createSandboxDestructiveGrant({
            chat_session_id: request.chatSessionId,
            path_prefix: path.startsWith("work/") ? path : `work/${path}`,
            action: "delete_path",
            sandbox_session_id: request.sandboxSessionId,
            command_intent_digest: request.commandIntentDigest,
            ttl_seconds: 300,
            reason: "user_confirmed_single_use_in_chat",
          }),
        );
      }
      return results;
    },
    onSuccess: () => {
      toast.success(translateUi("已授权下一次匹配的删除命令，使用后立即失效", "The next matching deletion command is authorized. Permission expires after use"));
      onGranted?.();
      onClose();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        {request ? (
          <>
            <DialogHeader>
              <div className="flex items-start gap-3">
                <ShieldAlert className="mt-0.5 size-5 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <DialogTitle>{translateUi("需要授权删除会话工作区文件", "Permission to delete conversation workspace files required")}</DialogTitle>
                  <DialogDescription className="leading-6">
                    {request.message ||
                      translateUi("智能体请求删除会话沙箱内的文件。这只影响当前会话工作区，不会删除你电脑上的真实文件。", "The agent requests deletion of files in this conversation's sandbox. Files on your computer will not be deleted.")}
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>
            <div className="space-y-2.5 pl-8">
              <p className="text-xs leading-5 text-muted-foreground">
                {translateUi("授权仅供下一次匹配这些路径的删除命令使用，使用后立即失效；路径或会话变化时必须重新确认。", "Permission applies only to the next deletion matching these paths and expires after use. Changes to paths or conversation require new confirmation.")}
              </p>
              <ul className="list-disc space-y-1 rounded-lg border bg-muted/40 py-2 pr-3 pl-7 font-mono text-xs">
                {request.paths.map((path) => (
                  <li key={path} className="break-all">{path}</li>
                ))}
              </ul>
            </div>
            <DialogFooter>
              <Button onClick={onClose} size="sm" variant="outline">
                {translateUi("拒绝", "Deny")}
              </Button>
              <Button disabled={grant.isPending} onClick={() => grant.mutate()} size="sm">
                {grant.isPending ? translateUi("授权中…", "Authorizing…") : translateUi("允许本次", "Allow this time")}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
