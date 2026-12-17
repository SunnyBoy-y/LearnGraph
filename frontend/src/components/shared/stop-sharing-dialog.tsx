import { useState } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export function useStopSharing() {
  const [target, setTarget] = useState<{ name: string; confirm: () => void; all: boolean }>();
  const request = (name: string, confirm: () => void, all = false) => setTarget({ name, confirm, all });
  const dialog = (
    <AlertDialog open={Boolean(target)} onOpenChange={open => { if (!open) setTarget(undefined); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>停止分享“{target?.name}”？</AlertDialogTitle>
          <AlertDialogDescription>
            {target?.all ? "撤销后，此次分享的所有链接将立即失效。" : "撤销后，原链接将立即失效。"}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction onClick={() => target?.confirm()}>停止分享</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  return { request, dialog };
}
