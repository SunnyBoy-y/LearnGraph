import type { ReactNode } from "react";
import { PromptInputBody } from "@/components/ai-elements/prompt-input";
import { InputGroupAddon } from "@/components/ui/input-group";

/** Shared input-group regions used by the main chat and side conversations. */
export function ChatComposerStart({ children }: { children: ReactNode }) {
  return <InputGroupAddon align="inline-start" className="chat-composer__start">{children}</InputGroupAddon>;
}

export function ChatComposerBody({ children }: { children: ReactNode }) {
  return <PromptInputBody>{children}</PromptInputBody>;
}

export function ChatComposerEnd({ children }: { children: ReactNode }) {
  return <InputGroupAddon align="inline-end" className="chat-composer__end">{children}</InputGroupAddon>;
}
