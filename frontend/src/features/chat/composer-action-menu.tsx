import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Camera, FolderOpen, Image, X } from 'lucide-react';
import { ComposerSheetBody } from '@/components/chat/composer-sheet-body';
import {
  PromptInputActionMenu,
  PromptInputActionMenuContent,
  PromptInputActionMenuTrigger,
  PromptInputActionMenuItem,
  PromptInputImagePicker,
} from "@/components/ai-elements/prompt-input";

const viewportPadding = 8;
const triggerGap = 4;
const menuHeightLimit = 470;

export function ComposerActionMenu({ children, disabledHint, phone, onPhoto, onAttach, attachmentDisabled }: {
  children: ReactNode;
  disabledHint?: string;
  phone?: boolean;
  onPhoto?: () => void;
  onAttach?: () => void;
  attachmentDisabled?: boolean;
}) {
  useUiLocale();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [space, setSpace] = useState({ above: 0, below: 0 });

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!open || !trigger || phone) return;

    const viewport = window.visualViewport;
    const update = () => {
      const rect = trigger.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const above = Math.max(0, Math.floor(rect.top - top - viewportPadding - triggerGap));
      const below = Math.max(0, Math.floor(bottom - rect.bottom - viewportPadding - triggerGap));
      setSpace((current) => current.above === above && current.below === below ? current : { above, below });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(trigger);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, [open, phone]);

  return (
    <PromptInputActionMenu onOpenChange={setOpen} open={open && !disabledHint}>
      {phone && <>
        {!onPhoto && <PromptInputImagePicker ref={camera} camera />}
        <PromptInputImagePicker ref={album} />
      </>}
      <PromptInputActionMenuTrigger
        aria-label={translateUi("打开对话功能菜单", "Open conversation actions")}
        className="chat-composer__add"
        ref={triggerRef}
        // A bottom sheet covers its trigger. Opening on pointerdown would let
        // the same touch release select the item now underneath the finger.
        onPointerDown={phone ? event => event.preventDefault() : undefined}
        onClick={phone ? () => setOpen(true) : undefined}
        disabled={Boolean(disabledHint)}
        title={disabledHint}
        style={disabledHint ? { pointerEvents: "auto" } : undefined}
        tooltip={phone ? undefined : disabledHint ?? translateUi("打开功能菜单", "Open actions")}
      />
      <PromptInputActionMenuContent
        className={phone ? 'chat-plus-menu composer-sheet' : 'chat-plus-menu'}
        onPointerDownOutside={phone ? event => {
          const backdrop = event.target;
          if (!(backdrop instanceof HTMLElement) || !backdrop.hasAttribute('data-radix-popper-content-wrapper')) return;
          // Keep the backdrop mounted through pointerup so the synthetic touch
          // click cannot land on the underlying model picker or navigation.
          event.preventDefault();
          backdrop.addEventListener('click', () => setOpen(false), { once: true });
        } : undefined}
        collisionPadding={viewportPadding}
        side={space.above >= Math.min(menuHeightLimit, space.below) ? "top" : "bottom"}
        sideOffset={triggerGap}
        style={phone ? undefined : {
          "--chat-plus-menu-above": `${Math.min(menuHeightLimit, space.above)}px`,
          "--chat-plus-menu-below": `${Math.min(menuHeightLimit, space.below)}px`,
        } as CSSProperties}
      >
        {phone ? <ComposerSheetBody onDismiss={() => setOpen(false)}>
          <div className="composer-picker__header">
            <strong>{translateUi('添加', 'Add')}</strong>
            <PromptInputActionMenuItem aria-label={translateUi('关闭', 'Close')}><X /></PromptInputActionMenuItem>
          </div>
          <div className="composer-media">
            <PromptInputActionMenuItem disabled={attachmentDisabled} onSelect={onPhoto ?? (() => camera.current?.click())}>
              <Camera />{translateUi('拍照', 'Camera')}
            </PromptInputActionMenuItem>
            <PromptInputActionMenuItem disabled={attachmentDisabled} onSelect={() => album.current?.click()}>
              <Image />{translateUi('相册', 'Photos')}
            </PromptInputActionMenuItem>
            <PromptInputActionMenuItem disabled={attachmentDisabled} onSelect={onAttach}>
              <FolderOpen />{translateUi('文件', 'Files')}
            </PromptInputActionMenuItem>
          </div>
          {children}
        </ComposerSheetBody> : children}
      </PromptInputActionMenuContent>
    </PromptInputActionMenu>
  );
}
