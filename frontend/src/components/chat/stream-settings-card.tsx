import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useId, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, Info, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import "./stream-settings-card.css";

export function StreamSettingsCard({
  ariaLabel,
  className,
  children,
}: {
  ariaLabel: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <TooltipProvider delayDuration={180}>
      <section
        aria-label={ariaLabel}
        className={cn(
          "stream-settings-card min-w-0 rounded-2xl border border-border bg-card px-5 py-4 text-card-foreground",
          className,
        )}
      >
        {children}
      </section>
    </TooltipProvider>
  );
}

export function StreamSettingsHeader({
  icon: Icon,
  title,
  description,
  iconVariant = "inline",
  infoTooltip,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  iconVariant?: "inline" | "badge";
  infoTooltip?: string;
  action?: ReactNode;
}) {
  useUiLocale();
  return (
    <header className="stream-settings-card__header flex items-start justify-between gap-3">
      {iconVariant === "badge" ? (
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/70 text-foreground"
          >
            <Icon className="size-4.5" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <h3 className="stream-settings-card__title text-base leading-6 font-semibold text-foreground">{title}</h3>
            {description && (
              <p className="stream-settings-card__description text-[13px] leading-5 text-muted-foreground">{description}</p>
            )}
          </div>
        </div>
      ) : (
        <div className="min-w-0 space-y-1">
          <h3 className="stream-settings-card__title flex items-center gap-2 text-base leading-6 font-semibold text-foreground">
            <Icon aria-hidden="true" className="size-4 shrink-0 text-foreground" />
            <span className="truncate">{title}</span>
          </h3>
          {description && (
            <p className="stream-settings-card__description text-[13px] leading-5 text-muted-foreground">{description}</p>
          )}
        </div>
      )}
      <div className="flex shrink-0 items-center gap-1">
        {action}
        {infoTooltip && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={translateUi("权限说明", "Permission details")}
                className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Info aria-hidden="true" className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="left" className="max-w-64 leading-relaxed">
              {infoTooltip}
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  );
}

export function StreamSettingsSection({
  divided = false,
  className,
  children,
}: {
  divided?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "mt-4 min-w-0",
        divided && "border-t border-border/80 pt-4",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function StreamSettingsMatrix({
  featureHeader = translateUi("功能", "Tool"),
  columns,
  children,
}: {
  featureHeader?: string;
  columns: readonly [string, string];
  children: ReactNode;
}) {
  useUiLocale();
  return (
    <div className="stream-settings-matrix mt-4" role="group" aria-label={translateUi("设置矩阵", "Settings matrix")}>
      <div className="stream-settings-matrix__header" aria-hidden="true">
        <span>{featureHeader}</span>
        <span className="stream-settings-matrix__col-head">{columns[0]}</span>
        <span className="stream-settings-matrix__col-head">{columns[1]}</span>
      </div>
      {children}
    </div>
  );
}

export function StreamSettingsSwitchCell({
  ariaLabel,
  columnLabel,
  checked,
  disabled,
  disabledReason,
  onCheckedChange,
}: {
  ariaLabel: string;
  columnLabel: string;
  checked: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  const showReason = Boolean(disabled && disabledReason);

  return (
    <div className="stream-settings-matrix__cell">
      <span className="stream-settings-matrix__cell-label" aria-hidden="true">
        {columnLabel}
      </span>
      <Tooltip open={showReason ? undefined : false}>
        <TooltipTrigger asChild>
          <span
            className="inline-flex items-center"
            tabIndex={showReason ? 0 : undefined}
            aria-label={showReason ? `${ariaLabel}不可用：${disabledReason}` : undefined}
          >
            <Switch
              aria-label={ariaLabel}
              checked={checked}
              disabled={disabled}
              onCheckedChange={onCheckedChange}
            />
          </span>
        </TooltipTrigger>
        {showReason && <TooltipContent side="top">{disabledReason}</TooltipContent>}
      </Tooltip>
    </div>
  );
}

export function StreamSettingsMatrixRow({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="stream-settings-matrix__row">
      <div className="flex min-w-0 items-start gap-2.5">
        <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <div className="text-sm leading-5 font-medium text-foreground">{title}</div>
          <p className="text-xs leading-4.5 text-muted-foreground">{description}</p>
        </div>
      </div>
      <div className="stream-settings-matrix__cells">{children}</div>
    </div>
  );
}

export interface StreamSettingsScopeOption<T extends string> {
  value: T;
  label: string;
  description: string;
  disabled?: boolean;
  disabledReason?: string;
}

export function StreamSettingsScopeGroup<T extends string>({
  ariaLabel,
  value,
  options,
  disabled,
  onValueChange,
}: {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<StreamSettingsScopeOption<T>>;
  disabled?: boolean;
  onValueChange: (value: T) => void;
}) {
  const groupId = useId();
  return (
    <RadioGroup
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onValueChange={(next) => onValueChange(next as T)}
      className="mt-4 gap-3"
    >
      {options.map((option) => {
        const optionDisabled = Boolean(disabled || option.disabled);
        const itemId = `${groupId}-${option.value}`;
        return (
          <label
            key={option.value}
            htmlFor={itemId}
            className={cn(
              "flex items-start gap-3 py-0.5 transition-opacity",
              optionDisabled ? "cursor-not-allowed opacity-55" : "cursor-pointer",
            )}
          >
            <RadioGroupItem
              id={itemId}
              value={option.value}
              disabled={optionDisabled}
              className="mt-0.5"
            />
            <span className="min-w-0 space-y-0.5">
              <span className="block text-sm leading-5 font-medium text-foreground">
                {option.label}
              </span>
              <span className="block text-xs leading-4.5 text-muted-foreground">
                {optionDisabled && option.disabledReason ? option.disabledReason : option.description}
              </span>
            </span>
          </label>
        );
      })}
    </RadioGroup>
  );
}

export function StreamSettingsFooter({
  status,
  statusTone = "muted",
  errorMessage,
  onRetry,
  retryDisabled,
  primaryLabel,
  primaryDisabled,
  onPrimaryClick,
}: {
  status?: string;
  statusTone?: "muted" | "success" | "warning";
  errorMessage?: string;
  onRetry?: () => void;
  retryDisabled?: boolean;
  primaryLabel: string;
  primaryDisabled?: boolean;
  onPrimaryClick: () => void;
}) {
  useUiLocale();
  return (
    <footer className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border/80 pt-3.5">
      <div className="min-w-0 flex-1 text-xs leading-5">
        {errorMessage ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="break-words">{errorMessage}</span>
            </span>
            {onRetry && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={retryDisabled}
                onClick={onRetry}
              >
                {translateUi("重试", "Retry")}
              </Button>
            )}
          </div>
        ) : status ? (
          <p
            role="status"
            className={cn(
              "inline-flex items-center gap-1.5",
              statusTone === "success"
                ? "text-emerald-600 dark:text-emerald-400"
                : statusTone === "warning"
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground",
            )}
          >
            {statusTone === "success" && (
              <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span>{status}</span>
          </p>
        ) : null}
      </div>
      <Button
        type="button"
        size="sm"
        className="rounded-full px-4"
        disabled={primaryDisabled}
        onClick={onPrimaryClick}
      >
        {primaryLabel}
      </Button>
    </footer>
  );
}
