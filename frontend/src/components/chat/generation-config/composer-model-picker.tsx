import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Box, ChevronLeft, ChevronRight, Settings2, Sparkles, Zap } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { useI18n } from '@/lib/i18n';
import { ComposerSheetBody } from '../composer-sheet-body';
import { getThinkingLabel } from '@/lib/model-choices';
import type { ThinkingMode } from '@/lib/session-composer-prefs';
import type { GenerationConfigMenuProps } from './generation-config-menu';
import { ModeCapabilities } from './mode-capabilities';
import { ModelSelector } from './model-selector';
import { ReasoningSelector } from './reasoning-selector';
import './composer-model-picker.css';

type PickerProps = Omit<GenerationConfigMenuProps, 'layout' | 'align' | 'side' | 'title' | 'contentClassName'
  | 'keepOpenOnModeSelect' | 'keepOpenOnModelSelect' | 'modelSearch' | 'onModelSearchChange'> & {
  phone: boolean;
  image?: boolean;
};

function EffortControl(props: PickerProps) {
  const { tx } = useI18n();
  const { thinkingMode, thinkingModes, thinkingRequired, responseMode, onThinkingChange, supportsAgent } = props;
  const available = thinkingModes.filter(mode => mode !== 'off');
  const disabled = responseMode === 'fast' && supportsAgent && !thinkingRequired;
  const label = tx('思考强度', 'Thinking effort');
  const drag = useRef<ThinkingMode | null>(null);
  const slide = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) return;
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const index = Math.floor((event.clientX - left) / width * available.length);
    const next = available[Math.min(available.length - 1, Math.max(index, 0))];
    if (next && next !== drag.current) {
      drag.current = next;
      onThinkingChange(next);
    }
  };
  if (!available.length) return null;
  if (document.documentElement.hasAttribute('data-winter')) {
    return <ReasoningSelector {...props} responseMode={supportsAgent ? responseMode : 'thinking'} onChange={onThinkingChange} />;
  }
  return <div data-slot="reasoning-selector">
    <div className="composer-picker__label">{label}
      {!thinkingRequired && !disabled && <Switch aria-label={tx('启用思考强度', 'Enable reasoning effort')}
        checked={thinkingMode !== 'off'} onCheckedChange={enabled => onThinkingChange(
          enabled ? (available.includes('medium') ? 'medium' : available[0]) : 'off',
        )} />}
    </div>
    <div className="composer-picker__segments" role="group" aria-label={label}
      onPointerDown={event => {
        if (!props.phone || disabled || !event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = thinkingMode;
        slide(event);
      }} onPointerMove={slide} onLostPointerCapture={() => { drag.current = null; }}>
      {available.map(mode => <button key={mode} type="button" disabled={disabled}
        aria-pressed={!disabled && mode === thinkingMode} onClick={() => onThinkingChange(mode)}>
        {getThinkingLabel(mode)}
      </button>)}
    </div>
  </div>;
}

/** Share choices and provider capabilities, not popup geometry or keyboard behavior. */
export function ComposerModelPicker(props: PickerProps) {
  const { tx } = useI18n();
  const { phone, open, onOpenChange, trigger, modelOnly, image, groups, providerId, modelId,
    responseMode, supportsAgent, thinkingRequired, onModeChange, onModelChange, onManageModels } = props;
  const [choosing, setChoosing] = useState(false);
  const modelButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const direct = modelOnly || image;
  const showList = direct || choosing;
  useEffect(() => {
    // The keyboard shortcut can also close the controlled picker from outside.
    if (!open) setChoosing(false);
    else if (showList && !phone) search.current?.focus({ preventScroll: true });
  }, [open, phone, showList]);
  const provider = groups.find(group => group.id === providerId);
  const model = provider?.models.find(item => item.id === modelId);
  const title = image ? tx('绘图模型', 'Image model') : showList ? tx('选择模型', 'Select model') : tx('模型与响应', 'Model and response');
  const changeOpen = (next: boolean) => {
    setChoosing(false);
    onOpenChange(next);
  };
  const goBack = () => {
    setChoosing(false);
    requestAnimationFrame(() => modelButton.current?.focus({ preventScroll: true }));
  };
  const escape = (event: KeyboardEvent) => {
    if (choosing && !direct) { event.preventDefault(); goBack(); }
  };
  const header = <div className="composer-picker__header">
    {choosing && !direct && <button type="button" aria-label={tx('返回模型与响应', 'Back to model and response')} onClick={goBack}><ChevronLeft /></button>}
    {phone ? <SheetTitle>{title}</SheetTitle> : <strong>{title}</strong>}
    <button type="button" onClick={() => changeOpen(false)}>{tx('完成', 'Done')}</button>
  </div>;
  const content = <>
    {(phone || showList) && header}
    {showList ? <ModelSelector panel searchRef={search} groups={groups} providerId={providerId} modelId={modelId}
      searchLabel={image ? tx('搜索绘图模型', 'Search image models') : undefined}
      searchPlaceholder={image ? tx('搜索绘图模型', 'Search image models') : undefined}
      emptyText={image ? tx('暂无已配置的绘图模型', 'No image models configured') : undefined}
      onSelect={(provider, id) => {
        onModelChange(provider, id);
        if (direct) changeOpen(false); else goBack();
      }} onManageModels={onManageModels} modelError={props.modelError} onRefreshModels={props.onRefreshModels} /> : <>
      {phone && <div className="composer-picker__label">{tx('当前模型', 'Current model')}</div>}
      <button className="composer-picker__current" type="button" ref={modelButton} onClick={() => setChoosing(true)}>
        <Box aria-hidden="true" />
        <span><strong>{model?.label || modelId || tx('选择模型', 'Select model')}</strong><small>{provider?.label}</small></span>
        <ChevronRight aria-hidden="true" />
      </button>
      {(supportsAgent || !thinkingRequired) && <>
      <div className="composer-picker__label">{tx('响应模式', 'Response mode')}
        <ModeCapabilities mode={responseMode} supportsAgent={supportsAgent} />
      </div>
      <div className="composer-picker__segments" role="group" aria-label={tx('响应模式', 'Response mode')}>
        <button type="button" aria-pressed={responseMode === 'fast'} disabled={thinkingRequired}
          title={thinkingRequired ? tx('此模型不支持极速模式', 'Fast mode is unavailable for this model') : undefined}
          onClick={() => onModeChange('fast')}><Zap />{tx('极速', 'Fast')}</button>
        <button type="button" aria-pressed={responseMode === 'agentic' && supportsAgent} disabled={!supportsAgent}
          title={!supportsAgent ? tx('此模型不支持工具调用', 'This model does not support tools') : undefined}
          onClick={() => onModeChange('agentic')}><Sparkles />{tx('智能体', 'Agent')}</button>
      </div>
      </>}
      <EffortControl {...props} />
      {onManageModels && <button type="button" className="composer-picker__manage" onClick={onManageModels}>
        <Settings2 />{tx('管理模型', 'Manage models')}<ChevronRight />
      </button>}
    </>}
    {props.extraContent}
  </>;
  const style = `composer-picker${showList ? ' is-choosing' : ''}`;
  return phone ? (
    <Sheet open={open} onOpenChange={changeOpen}>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent className={`${style} composer-sheet`} side="bottom" showCloseButton={false}
        aria-describedby={undefined} onEscapeKeyDown={escape}>
        <ComposerSheetBody onDismiss={() => changeOpen(false)}>{content}</ComposerSheetBody>
      </SheetContent>
    </Sheet>
  ) : (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className={style} aria-label={title} side="top" align="center" sideOffset={14}
        collisionPadding={12} onEscapeKeyDown={escape}>{content}</PopoverContent>
    </Popover>
  );
}
