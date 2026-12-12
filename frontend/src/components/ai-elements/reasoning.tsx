"use client";

import { tx as translateUi } from '@/lib/i18n'


import { useControllableState } from "@radix-ui/react-use-controllable-state";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { LazyStreamdown } from "@/components/ai-elements/lazy-streamdown";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { BrainIcon, ChevronDownIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";


interface ReasoningContextValue {
  isStreaming: boolean;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  duration: number | undefined;
}

const ReasoningContext = createContext<ReasoningContextValue | null>(null);

const useReasoning = () => {
  const context = useContext(ReasoningContext);
  if (!context) {
    throw new Error("Reasoning components must be used within Reasoning");
  }
  return context;
};

export type ReasoningProps = ComponentProps<typeof Collapsible> & {
  isStreaming?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  duration?: number;
};

const AUTO_CLOSE_DELAY = 1000;
const MS_IN_S = 1000;

export const Reasoning = memo(
  ({
    className,
    isStreaming = false,
    open,
    defaultOpen,
    onOpenChange,
    duration: durationProp,
    children,
    ...props
  }: ReasoningProps) => {
    const resolvedDefaultOpen = defaultOpen ?? false;
    // Track if defaultOpen was explicitly set to false (to prevent auto-open)
    const isExplicitlyClosed = defaultOpen === false;

    const [isOpen, setIsOpen] = useControllableState<boolean>({
      defaultProp: resolvedDefaultOpen,
      onChange: onOpenChange,
      prop: open,
    });
    const [duration, setDuration] = useControllableState<number | undefined>({
      defaultProp: undefined,
      prop: durationProp,
    });

    const hasEverStreamedRef = useRef(isStreaming);
    const [hasAutoClosed, setHasAutoClosed] = useState(false);
    const startTimeRef = useRef<number | null>(null);

    // Track when streaming starts and compute duration
    useEffect(() => {
      if (isStreaming) {
        hasEverStreamedRef.current = true;
        if (startTimeRef.current === null) {
          startTimeRef.current = Date.now();
        }
      } else if (startTimeRef.current !== null) {
        setDuration(Math.ceil((Date.now() - startTimeRef.current) / MS_IN_S));
        startTimeRef.current = null;
      }
    }, [isStreaming, setDuration]);

    // Auto-open when streaming starts only if the consumer did not pin closed
    // (ChatGPT-style collapsed thinking chain defaults to closed).
    useEffect(() => {
      if (isStreaming && !isOpen && !isExplicitlyClosed && defaultOpen === true) {
        setIsOpen(true);
      }
    }, [isStreaming, isOpen, setIsOpen, isExplicitlyClosed, defaultOpen]);

    // Auto-close when streaming ends (once only, and only if it ever streamed)
    useEffect(() => {
      if (
        hasEverStreamedRef.current &&
        !isStreaming &&
        isOpen &&
        !hasAutoClosed
      ) {
        const timer = setTimeout(() => {
          setIsOpen(false);
          setHasAutoClosed(true);
        }, AUTO_CLOSE_DELAY);

        return () => clearTimeout(timer);
      }
    }, [isStreaming, isOpen, setIsOpen, hasAutoClosed]);

    const handleOpenChange = useCallback(
      (newOpen: boolean) => {
        setIsOpen(newOpen);
      },
      [setIsOpen]
    );

    const contextValue = useMemo(
      () => ({ duration, isOpen, isStreaming, setIsOpen }),
      [duration, isOpen, isStreaming, setIsOpen]
    );

    return (
      <ReasoningContext.Provider value={contextValue}>
        <Collapsible
          className={cn("not-prose mb-4", className)}
          onOpenChange={handleOpenChange}
          open={isOpen}
          {...props}
        >
          {children}
        </Collapsible>
      </ReasoningContext.Provider>
    );
  }
);

export type ReasoningTriggerProps = ComponentProps<
  typeof CollapsibleTrigger
> & {
  getThinkingMessage?: (isStreaming: boolean, duration?: number) => ReactNode;
};

const defaultGetThinkingMessage = (isStreaming: boolean, duration?: number) => {
  if (isStreaming || duration === 0) {
    return <p>{translateUi("正在思考…", "Thinking…")}</p>;
  }
  if (duration === undefined) {
    return <p>{translateUi("思考过程", "Reasoning")}</p>;
  }
  if (duration < 60) {
    return <p>{translateUi("思考了", "Reasoned for ")} {duration}s</p>;
  }
  const minutes = Math.floor(duration / 60);
  const remain = duration % 60;
  return (
    <p>
      {translateUi("思考了", "Reasoned for ")} {minutes}m{remain ? ` ${remain}s` : ""}
    </p>
  );
};

export const ReasoningTrigger = memo(
  ({
    className,
    children,
    getThinkingMessage = defaultGetThinkingMessage,
    ...props
  }: ReasoningTriggerProps) => {
    const { isStreaming, isOpen, duration } = useReasoning();

    return (
      <CollapsibleTrigger
        className={cn(
          "flex w-full items-center gap-2 text-muted-foreground text-sm transition-colors hover:text-foreground",
          className
        )}
        {...props}
      >
        {children ?? (
          <>
            <BrainIcon className="size-4" />
            {getThinkingMessage(isStreaming, duration)}
            <ChevronDownIcon
              className={cn(
                "size-4 transition-transform duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
                isOpen ? "rotate-0" : "rotate-[-90deg]"
              )}
            />
          </>
        )}
      </CollapsibleTrigger>
    );
  }
);

export type ReasoningContentProps = ComponentProps<
  typeof CollapsibleContent
> & {
  children: string;
};

/** Split streaming text so a live indicator can sit before the last line. */
function splitStreamingLastLine(content: string) {
  if (!content) {
    return { head: "", last: "" };
  }
  const lines = content.split("\n");
  let lastIndex = lines.length - 1;
  // Prefer the last non-empty line so a trailing newline doesn't hide the marker.
  while (lastIndex > 0 && !lines[lastIndex]?.trim()) {
    lastIndex -= 1;
  }
  return {
    head: lines.slice(0, lastIndex).join("\n"),
    last: lines.slice(lastIndex).join("\n"),
  };
}

export const ReasoningContent = memo(
  ({ className, children, ...props }: ReasoningContentProps) => {
    const { isStreaming } = useReasoning();
    const content = typeof children === "string" ? children : "";
    const { head, last } = isStreaming
      ? splitStreamingLastLine(content)
      : { head: "", last: content };

    return (
      <CollapsibleContent
        className={cn(
          "mt-4 text-sm",
          "duration-[var(--motion-card)] data-[state=open]:ease-[var(--ease-enter)] data-[state=closed]:ease-[var(--ease-exit)] data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-1 data-[state=open]:slide-in-from-top-1 text-muted-foreground outline-none data-[state=closed]:animate-out data-[state=open]:animate-in",
          isStreaming && "reasoning-content--streaming",
          className
        )}
        {...props}
      >
        <ExpandableContent
          expandedWhileStreaming
          label={translateUi("步骤详情", "Step details")}
          lineLimit={18}
          streaming={isStreaming}
        >
          {isStreaming ? (
            <>
              {head ? (
                <LazyStreamdown>{head}</LazyStreamdown>
              ) : null}
              <div className="reasoning-streaming-last-line">
                <span
                  aria-hidden="true"
                  className="reasoning-streaming-dot"
                />
                {last ? (
                  <div className="reasoning-streaming-last-line__text">
                    <LazyStreamdown>{last}</LazyStreamdown>
                  </div>
                ) : (
                  <span className="sr-only">{translateUi("处理中", "Processing")}</span>
                )}
              </div>
            </>
          ) : (
            <LazyStreamdown>{children}</LazyStreamdown>
          )}
        </ExpandableContent>
      </CollapsibleContent>
    );
  }
);

Reasoning.displayName = "Reasoning";
ReasoningTrigger.displayName = "ReasoningTrigger";
ReasoningContent.displayName = "ReasoningContent";
