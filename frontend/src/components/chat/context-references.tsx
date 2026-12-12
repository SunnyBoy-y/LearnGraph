import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import type { ReactNode } from "react";
import { ChevronDown, Files } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { MessagePart } from "@/types/sessions";

export function ContextReferences({ parts, renderPart }: {
  parts: MessagePart[];
  renderPart: (part: MessagePart) => ReactNode;
}) {
  useUiLocale();
  return (
    <Collapsible className="w-full min-w-0">
      <CollapsibleTrigger
        aria-label={`回答引用的上下文 ${parts.length} 个文件`}
        className="group flex min-h-9 max-w-full items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-1.5 text-left text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <Files aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span>{translateUi("回答引用的上下文", "Context referenced by this response")}</span>
        <span className="shrink-0 text-muted-foreground">{parts.length} {translateUi("个文件", " files")}</span>
        <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="context-references-list min-w-0 pt-2">
        {parts.map(renderPart)}
      </CollapsibleContent>
    </Collapsible>
  );
}
