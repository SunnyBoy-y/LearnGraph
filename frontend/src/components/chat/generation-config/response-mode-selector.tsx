import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/components/ui/dropdown-menu";
import { responseModeLabel } from "@/lib/generation-config";
import type { ResponseMode } from "@/lib/session-composer-prefs";
import { cn } from "@/lib/utils";
import { CONFIG_MENU_ROW, keepMenuOpen } from "./floating-menu";
import { ModeCapabilities } from "./mode-capabilities";

export interface ResponseModeSelectorProps {
  value: ResponseMode;
  onChange: (mode: ResponseMode) => void;
  supportsAgent: boolean;
  hasThinkingModes: boolean;
  thinkingRequired?: boolean;
  keepOpenOnSelect?: boolean;
  /** "menu" renders DropdownMenuRadioItems; "inline" renders compact segmented buttons. */
  variant?: "menu" | "inline";
}

export function ResponseModeSelector({
  value,
  onChange,
  supportsAgent,
  hasThinkingModes,
  thinkingRequired = false,
  keepOpenOnSelect = true,
  variant = "menu",
}: ResponseModeSelectorProps) {
  useUiLocale();
  const showThinkingOnlyOption = !supportsAgent && hasThinkingModes;
  const fastDisabledReason = thinkingRequired ? translateUi("此模型不支持极速模式", "Fast mode is unavailable for this model") : undefined;
  const agentDisabledReason = !supportsAgent ? translateUi("此模型不支持工具调用", "This model does not support tools") : undefined;

  if (variant === "inline") {
    const options: Array<{ mode: ResponseMode; disabled: boolean }> = [
      { mode: "fast", disabled: thinkingRequired },
      ...(showThinkingOnlyOption
        ? [{ mode: "thinking" as const, disabled: false }]
        : []),
      { mode: "agentic", disabled: !supportsAgent },
    ];
    return (
      <div className="space-y-1.5" data-slot="response-mode-selector">
        <div
          role="radiogroup"
          aria-label={translateUi("响应模式", "Response mode")}
          className="grid gap-1 rounded-lg bg-muted/60 p-1"
          style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
        >
          {options.map(({ mode, disabled }) => {
            const active = value === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                title={mode === "fast" ? fastDisabledReason : mode === "agentic" ? agentDisabledReason : undefined}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => onChange(mode)}
                className={cn(
                  "rounded-md px-2 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                  disabled && "cursor-not-allowed opacity-45",
                )}
              >
                {responseModeLabel(mode)}
              </button>
            );
          })}
        </div>
        <div className="flex justify-end px-1 py-0.5"><ModeCapabilities mode={value} supportsAgent={supportsAgent} /></div>
      </div>
    );
  }

  return (
    <div data-slot="response-mode-selector">
      <DropdownMenuRadioGroup
        value={value}
        onValueChange={(next) => onChange(next as ResponseMode)}
      >
        <DropdownMenuRadioItem
          className={CONFIG_MENU_ROW}
          value="fast"
          disabled={thinkingRequired}
          title={fastDisabledReason}
          onSelect={keepOpenOnSelect ? keepMenuOpen : undefined}
        >
          <span>{translateUi("极速", "Fast")}</span><ModeCapabilities mode="fast" supportsAgent={supportsAgent} decorative />
        </DropdownMenuRadioItem>
        {showThinkingOnlyOption ? (
          <DropdownMenuRadioItem
            className={CONFIG_MENU_ROW}
            value="thinking"
            onSelect={keepOpenOnSelect ? keepMenuOpen : undefined}
          >
            <span>{translateUi("思考", "Think")}</span><ModeCapabilities mode="thinking" supportsAgent={supportsAgent} decorative />
          </DropdownMenuRadioItem>
        ) : null}
        <DropdownMenuRadioItem
          className={CONFIG_MENU_ROW}
          value="agentic"
          disabled={!supportsAgent}
          title={agentDisabledReason}
          onSelect={keepOpenOnSelect ? keepMenuOpen : undefined}
        >
          <span>{translateUi("智能体", "Agent")}</span><ModeCapabilities mode="agentic" supportsAgent={supportsAgent} decorative />
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
    </div>
  );
}
