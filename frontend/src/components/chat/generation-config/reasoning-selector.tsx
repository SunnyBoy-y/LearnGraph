import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMemo } from "react";

import {
  ThinkingSlider,
  thinkingEffortStops,
  thinkingStopIndex,
} from "@/components/chat/thinking-slider";
import type { ResponseMode, ThinkingMode } from "@/lib/session-composer-prefs";
import { cn } from "@/lib/utils";

export interface ReasoningSelectorProps {
  responseMode: ResponseMode;
  thinkingMode: ThinkingMode;
  /** Supported reasoning efforts declared by the current model (excluding "off"). */
  thinkingModes: readonly ThinkingMode[];
  thinkingRequired?: boolean;
  onChange: (mode: ThinkingMode) => void;
  disabled?: boolean;
  showTitle?: boolean;
  className?: string;
}

export function ReasoningSelector({
  responseMode,
  thinkingMode,
  thinkingModes,
  thinkingRequired = false,
  onChange,
  disabled = false,
  showTitle = true,
  className,
}: ReasoningSelectorProps) {
  useUiLocale();
  const nonOffModes = useMemo(
    () => thinkingModes.filter((mode) => mode !== "off"),
    [thinkingModes],
  );

  const stops = useMemo(
    () =>
      nonOffModes.length > 0
        ? thinkingEffortStops(nonOffModes, thinkingRequired)
        : [],
    [nonOffModes, thinkingRequired],
  );

  const activeIndex = useMemo(
    () => thinkingStopIndex(responseMode, thinkingMode, stops),
    [responseMode, thinkingMode, stops],
  );

  const isDisabled = disabled || (responseMode === "fast" && !thinkingRequired);

  if (!stops.length) {
    return (
      <div
        className={cn("flex items-center justify-between gap-2", className)}
        data-slot="reasoning-selector"
      >
        {showTitle ? (
          <p className="text-xs font-medium text-foreground">{translateUi("思考强度", "Thinking effort")}</p>
        ) : null}
        <span className="text-xs text-muted-foreground" title={translateUi("使用服务商默认配置", "Uses provider defaults")}>{translateUi("默认", "Default")}</span>
      </div>
    );
  }

  return (
    <div
      className={cn("space-y-2", className)}
      data-slot="reasoning-selector"
    >
      {showTitle ? (
        <p className="text-xs font-medium text-foreground">{translateUi("思考强度", "Thinking effort")}</p>
      ) : null}
      <ThinkingSlider
        stops={stops}
        value={activeIndex}
        disabled={isDisabled}
        onChange={(index) => {
          const stop = stops[index];
          if (stop) onChange(stop.thinking as ThinkingMode);
        }}
      />
    </div>
  );
}
