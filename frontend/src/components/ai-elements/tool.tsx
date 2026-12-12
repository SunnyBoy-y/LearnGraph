"use client";

import { useI18n as useUiLocale } from '@/lib/i18n'
import { tx as translateUi } from '@/lib/i18n'


import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import {
  CheckCircleIcon,
  ChevronDownIcon,
  CircleIcon,
  ClockIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { isValidElement } from "react";

import { CodeBlock } from "./code-block";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";

export type ToolProps = ComponentProps<typeof Collapsible>;

export const Tool = ({ className, ...props }: ToolProps) => (
  <Collapsible
    className={cn("group not-prose mb-2 w-full rounded-md border", className)}
    {...props}
  />
);

export type ToolPart = ToolUIPart | DynamicToolUIPart;

export type ToolHeaderProps = {
  taskKey?: string;
  title?: string;
  className?: string;
} & (
  | { type: ToolUIPart["type"]; state: ToolUIPart["state"]; toolName?: never }
  | {
      type: DynamicToolUIPart["type"];
      state: DynamicToolUIPart["state"];
      toolName: string;
    }
);

const statusLabels: Record<ToolPart["state"], string> = {
  "approval-requested": "待批准",
  "approval-responded": "已响应",
  get "input-available"() { return translateUi("进行中", "In progress") },
  "input-streaming": "准备中",
  get "output-available"() { return translateUi("完成", "Done") },
  get "output-denied"() { return translateUi("已拒绝", "Denied") },
  get "output-error"() { return translateUi("失败", "Failed") },
};

const statusIcons: Record<ToolPart["state"], ReactNode> = {
  "approval-requested": <ClockIcon className="size-3.5 text-amber-600 dark:text-amber-400" />,
  "approval-responded": <CheckCircleIcon className="size-3.5 text-blue-600 dark:text-blue-400" />,
  "input-available": <ClockIcon className="size-3.5" />,
  "input-streaming": <CircleIcon className="size-3.5" />,
  "output-available": <CheckCircleIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />,
  "output-denied": <XCircleIcon className="size-3.5 text-orange-600 dark:text-orange-400" />,
  "output-error": <XCircleIcon className="size-3.5 text-red-600 dark:text-red-400" />,
};

const getStatusBadge = (status: ToolPart["state"], taskKey: string) => (
  <Badge className="gap-1 rounded-full px-1.5 py-0 text-[10px]" variant="secondary">
    {status === 'input-available' || status === 'output-available'
      ? <TaskStatusIcon taskKey={taskKey} status={status === 'output-available' ? 'succeeded' : 'running'} className="size-3.5" />
      : statusIcons[status]}
    {statusLabels[status]}
  </Badge>
);

export const ToolHeader = ({
  className,
  title,
  type,
  state,
  toolName,
  taskKey,
  ...props
}: ToolHeaderProps) => {
  const derivedName =
    type === "dynamic-tool" ? toolName : type.split("-").slice(1).join("-");

  return (
    <CollapsibleTrigger
      className={cn(
        "flex w-full items-center justify-between gap-3 px-0 py-1.5",
        className
      )}
      {...props}
    >
      <div className="flex min-w-0 items-center gap-2">
        <WrenchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium text-sm text-muted-foreground">
          {title ?? derivedName}
        </span>
        {getStatusBadge(state, taskKey ?? derivedName)}
      </div>
      <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-[var(--motion-fast)] ease-[var(--ease-standard)] group-data-[state=closed]:rotate-[-90deg]" />
    </CollapsibleTrigger>
  );
};

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "duration-[var(--motion-card)] data-[state=open]:ease-[var(--ease-enter)] data-[state=closed]:ease-[var(--ease-exit)] data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-1 data-[state=open]:slide-in-from-top-1 space-y-3 py-2 text-popover-foreground outline-none data-[state=closed]:animate-out data-[state=open]:animate-in",
      className
    )}
    {...props}
  />
);

export type ToolInputProps = ComponentProps<"div"> & {
  input: ToolPart["input"];
};

// Large tool payloads used to always go through Shiki. That is expensive for
// agent sessions with many tools; keep a plain-text path for bulky JSON and only
// highlight moderate payloads.
const TOOL_HIGHLIGHT_MAX_CHARS = 12_000;

function formatToolJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function ToolCode({ code }: { code: string }) {
  useUiLocale();
  if (code.length > TOOL_HIGHLIGHT_MAX_CHARS) {
    return (
      <ExpandableContent className="tool-code" label={translateUi("完整内容", "Full content")} lineLimit={24}>
        <pre className="m-0 p-4 font-mono text-xs whitespace-pre-wrap break-words">
          {code}
        </pre>
      </ExpandableContent>
    );
  }
  return (
    <ExpandableContent className="tool-code" label={translateUi("完整内容", "Full content")} lineLimit={24}>
      <CodeBlock code={code} language="json" />
    </ExpandableContent>
  );
}

export const ToolInput = ({ className, input, ...props }: ToolInputProps) => (
  <div className={cn("space-y-2 overflow-hidden", className)} {...props}>
    <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
      {translateUi("参数", "Parameters")}
    </h4>
    <div className="rounded-md bg-muted/50">
      <ToolCode code={formatToolJson(input)} />
    </div>
  </div>
);

export type ToolOutputProps = ComponentProps<"div"> & {
  output: ToolPart["output"];
  errorText: ToolPart["errorText"];
};

export const ToolOutput = ({
  className,
  output,
  errorText,
  ...props
}: ToolOutputProps) => {
  useUiLocale();
  if (!(output || errorText)) {
    return null;
  }

  let Output = <div>{output as ReactNode}</div>;

  if (typeof output === "object" && !isValidElement(output)) {
    Output = <ToolCode code={formatToolJson(output)} />;
  } else if (typeof output === "string") {
    Output = <ToolCode code={output} />;
  }

  return (
    <div className={cn("space-y-2", className)} {...props}>
      <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
        {errorText ? "错误" : "结果"}
      </h4>
      <div
        className={cn(
          "overflow-x-auto rounded-md text-xs [&_table]:w-full",
          errorText
            ? "bg-destructive/10 text-destructive"
            : "bg-muted/50 text-foreground"
        )}
      >
        {errorText ? (
          <ExpandableContent className="tool-error" label={translateUi("错误详情", "Error details")} lineLimit={12}>
            <div>{errorText}</div>
          </ExpandableContent>
        ) : null}
        {Output}
      </div>
    </div>
  );
};
