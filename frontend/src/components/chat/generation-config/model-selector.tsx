import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { Check, Image as ImageIcon, Search, Settings } from "lucide-react";

import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type { ModelSelectorGroup } from "@/lib/generation-config";
import {
  fuzzyModelMatch,
  modelChoiceValue,
  parseModelChoiceValue,
} from "@/lib/model-choices";
import { cn } from "@/lib/utils";
import { CONFIG_MENU_ROW, keepMenuOpen } from "./floating-menu";

export interface ModelSelectorProps {
  groups: readonly ModelSelectorGroup[];
  providerId: string;
  modelId: string;
  onSelect: (providerId: string, modelId: string) => void;
  onManageModels?: () => void;
  onRefreshModels?: () => void;
  modelError?: boolean;
  /** Keep the enclosing menu open after picking a model (e.g. retry draft). */
  keepOpenOnSelect?: boolean;
  searchLabel?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  manageLabel?: string;
  /** Optional controlled search query. */
  search?: string;
  onSearchChange?: (value: string) => void;
  /** Optional max-height class when rendered inline inside a parent menu. */
  listClassName?: string;
  className?: string;
  /** In a sheet/popover the rows are regular controls, not Radix menu items. */
  panel?: boolean;
  searchRef?: Ref<HTMLInputElement>;
}

export function ModelSelector({
  groups,
  providerId,
  modelId,
  onSelect,
  onManageModels,
  onRefreshModels,
  modelError = false,
  keepOpenOnSelect = false,
  searchLabel = translateUi("搜索模型", "Search models"),
  searchPlaceholder = translateUi("搜索模型", "Search models"),
  emptyText = translateUi("暂无可用模型", "No models available"),
  manageLabel = translateUi("管理模型", "Manage models"),
  search: controlledSearch,
  onSearchChange,
  listClassName,
  className,
  panel = false,
  searchRef,
}: ModelSelectorProps) {
  useUiLocale();
  const [internalSearch, setInternalSearch] = useState("");
  const query = controlledSearch ?? internalSearch;
  const setQuery = onSearchChange ?? setInternalSearch;
  const listRef = useRef<HTMLDivElement>(null);

  const trimmedQuery = query.trim();

  const filteredGroups = useMemo(() => {
    if (!trimmedQuery) return groups;
    return groups
      .map((group) => ({
        ...group,
        models: group.models.filter((model) =>
          fuzzyModelMatch([model.id, model.label, group.label].filter(Boolean).join(' '), trimmedQuery),
        ),
      }))
      .filter((group) => group.models.length > 0);
  }, [groups, trimmedQuery]);

  const selectedValue =
    providerId && modelId ? modelChoiceValue(providerId, modelId) : "";

  const anyLoading = groups.some((group) => group.loading);
  const Label = panel ? 'div' : DropdownMenuLabel;
  const renderGroup = (children: ReactNode) => panel ? <div>{children}</div> : (
    <DropdownMenuRadioGroup value={selectedValue} onValueChange={(value) => {
      const choice = parseModelChoiceValue(value);
      if (choice) onSelect(choice.providerId, choice.modelId);
    }}>{children}</DropdownMenuRadioGroup>
  );
  const renderAction = (action: () => void, content: ReactNode, error = false) => {
    const style = cn(CONFIG_MENU_ROW, error && 'text-destructive');
    if (panel) return <button type="button" className={style} onClick={action}>{content}</button>;
    return <DropdownMenuItem className={style} onSelect={event => {
      if (error) event.preventDefault();
      action();
    }}>{content}</DropdownMenuItem>;
  };

  return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col", className)}
      data-slot="model-selector"
    >
      {/* Fixed search header */}
      <div className="shrink-0 px-1 pb-1.5 pt-0.5">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={searchRef}
            aria-label={searchLabel}
            className="model-selector__search h-8 pl-8 text-xs"
            placeholder={searchPlaceholder}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (panel && event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'm') return;
              if (event.key === "ArrowDown" || (panel && event.key === 'Enter')) {
                event.preventDefault();
                const firstItem = listRef.current?.querySelector<HTMLElement>(
                  '[role="menuitemradio"]:not([data-disabled]),button:enabled',
                );
                if (event.key === 'Enter') firstItem?.click();
                else firstItem?.focus();
                return;
              }
              if (event.key !== "Escape" && event.key !== "Tab") {
                event.stopPropagation();
              }
            }}
          />
        </div>
      </div>

      {/* Independent scrollable grouped model list */}
      <div
        ref={listRef}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain py-0.5",
          listClassName,
        )}
        data-slot="model-selector-list"
      >
        {filteredGroups.length > 0 ? (
          renderGroup(filteredGroups.map((group, groupIndex) => (
              <div
                key={group.id}
                className={
                  groupIndex > 0
                    ? "mt-1.5 border-t border-border/60 pt-1.5"
                    : undefined
                }
              >
                <Label className="px-2.5 pb-1 pt-1 text-[11px] font-medium text-muted-foreground">
                  {group.label}
                </Label>
                {group.models.length > 0 ? (
                  group.models.map((model) => {
                    const value = modelChoiceValue(group.id, model.id);
                    const content = <>
                      <span className="min-w-0 flex-1 truncate">
                        {model.label ?? model.id}
                      </span>
                      {model.capabilities?.supports_image_input ? (
                        <span
                          className="model-capability-badge shrink-0"
                          data-tooltip={translateUi("支持图片理解", "Supports image understanding")}
                          title={translateUi("支持图片理解", "Supports image understanding")}
                          aria-label={translateUi("支持图片理解", "Supports image understanding")}
                        >
                          <ImageIcon aria-hidden="true" className="size-3.5" />
                        </span>
                      ) : null}
                    </>;
                    if (panel) return (
                      <button type="button" key={value} disabled={model.remote === false}
                        aria-pressed={selectedValue === value} onClick={() => onSelect(group.id, model.id)}>
                        {content}{selectedValue === value && <Check aria-hidden="true" />}
                      </button>
                    );
                    return <DropdownMenuRadioItem key={value} value={value} disabled={model.remote === false}
                      onSelect={keepOpenOnSelect ? keepMenuOpen : undefined} className={cn(CONFIG_MENU_ROW, "pr-8")}>
                      {content}
                    </DropdownMenuRadioItem>;
                  })
                ) : (
                  <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
                    {group.loading
                      ? translateUi("正在载入模型…", "Loading models…")
                      : group.failed
                        ? translateUi("模型载入失败", "Failed to load models")
                        : translateUi("暂无可用模型", "No models available")}
                  </p>
                )}
              </div>
            )))
        ) : (
          <p className="px-2.5 py-3 text-center text-xs text-muted-foreground">
            {trimmedQuery
              ? translateUi("未找到匹配的模型", "No matching models")
              : anyLoading
                ? translateUi("正在载入模型…", "Loading models…")
                : groups.length === 0
                  ? translateUi("尚未配置可用模型", "No models configured")
                  : emptyText}
          </p>
        )}
      </div>

      {/* Fixed error refresh + manage footer */}
      {(modelError && onRefreshModels) || onManageModels ? (
        <div
          className="shrink-0 pt-1"
          data-slot="model-selector-footer"
        >
          {!panel && <DropdownMenuSeparator className="mx-1 mb-1 mt-0" />}
          {modelError && onRefreshModels && renderAction(onRefreshModels,
            translateUi("模型载入失败，点击重新载入", "Models failed to load. Click to reload"), true)}
          {onManageModels && renderAction(onManageModels, <>
            <Settings aria-hidden="true" className="size-4" /><span>{manageLabel}</span>
          </>)}
        </div>
      ) : null}
    </div>
  );
}
