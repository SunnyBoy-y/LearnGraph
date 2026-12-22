import { useRef, type ComponentProps, type ReactNode } from "react";
import { LoaderCircle, Plus } from "lucide-react";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { RailConversationComposer } from "@/features/chat/rail-conversation";

type Props = Pick<
  ComponentProps<typeof RailConversationComposer>,
  | "workspaceId"
  | "value"
  | "onChange"
  | "onSubmit"
  | "onStop"
  | "busy"
  | "disabled"
  | "inputRef"
  | "label"
  | "placeholder"
  | "sendLabel"
  | "stopLabel"
  | "controls"
  | "children"
> & {
  fileCount: number;
  uploading: boolean;
  attachLabel: string;
  onFiles: (files: File[]) => void;
  mode?: ReactNode;
};

// Keep channel uploads in the channel transport. The shared composer owns
// input sizing, the IME, voice transcription, keyboard submit and stop.
export function ChannelComposer({
  fileCount,
  uploading,
  onFiles,
  attachLabel,
  mode,
  children,
  ...input
}: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const canAttach =
    !input.disabled && !input.busy && !uploading && fileCount < 10;
  function accept(files: FileList) {
    if (canAttach && files.length) onFiles(Array.from(files));
  }
  return (
    <footer
      className="channel-composer"
      data-testid="channel-composer"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDropCapture={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        accept(e.dataTransfer.files);
      }}
    >
      <input
        hidden
        multiple
        ref={picker}
        type="file"
        onChange={(e) => {
          if (e.currentTarget.files) accept(e.currentTarget.files);
          e.currentTarget.value = "";
        }}
      />
      <RailConversationComposer
        {...input}
        busy={input.busy || uploading}
        onStop={input.busy ? input.onStop : undefined}
        hasAttachments={fileCount > 0}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            accept(e.clipboardData.files);
          }
        }}
        startControls={
          <>
            <PromptInputButton
              disabled={!canAttach}
              aria-label={attachLabel}
              title={attachLabel}
              className="chat-composer__add"
              onClick={() => picker.current?.click()}
            >
              {uploading ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : (
                <Plus className="size-[18px]" />
              )}
            </PromptInputButton>
            {mode}
          </>
        }
      >
        {children}
      </RailConversationComposer>
    </footer>
  );
}
