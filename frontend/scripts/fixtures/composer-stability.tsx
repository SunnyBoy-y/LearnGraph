import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUp, AudioLines, ChevronDown, Mic, MicOff, PhoneOff, Plus, Smile } from "lucide-react";
import { PromptInput, PromptInputBody, PromptInputButton, PromptInputSubmit, PromptInputTextarea } from "@/components/ai-elements/prompt-input";
import { InputGroupAddon } from "@/components/ui/input-group";
import { TooltipProvider } from "@/components/ui/tooltip";
import "@/index.css";
import "@/styles/mobile-hit-areas.css";

function Preview() {
  const [draft, setDraft] = useState("");
  const [active, setActive] = useState(false);
  const [before, setBefore] = useState(false);
  const [longLabel, setLongLabel] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const hasDraft = Boolean(draft.trim());

  return <main className="mx-auto grid max-w-3xl gap-6 p-4 sm:p-8">
    <h1 className="text-xl font-semibold">LearnGraph · 输入栏稳定性预览</h1>
    <div className="flex flex-wrap gap-4 text-sm">
      <label><input type="checkbox" checked={before} onChange={event => setBefore(event.target.checked)} /> 修复前（重现）</label>
      <label><input type="checkbox" checked={narrow} onChange={event => setNarrow(event.target.checked)} /> 窄栏</label>
      <label><input type="checkbox" checked={longLabel} onChange={event => setLongLabel(event.target.checked)} /> 最高档位</label>
    </div>
    <section style={{ container: "chat-pane / inline-size", maxWidth: narrow ? 360 : undefined }}>
      <PromptInput className="chat-composer" onSubmit={() => { setDraft(""); return true; }}>
        <InputGroupAddon align="inline-start" className="chat-composer__start">
          <PromptInputButton aria-label="添加" className="chat-composer__add"><Plus /></PromptInputButton>
        </InputGroupAddon>
        <PromptInputBody>
          <PromptInputTextarea aria-label="消息" placeholder="输入消息…" rows={1} className="chat-composer__textarea" value={draft} onChange={event => setDraft(event.target.value)} />
        </PromptInputBody>
        <InputGroupAddon align="inline-end" className="chat-composer__end">
          <PromptInputButton aria-label="思考档位" className="chat-composer__mode" onClick={() => setLongLabel(!longLabel)}><span style={before ? { minInlineSize: 0 } : undefined}>{longLabel ? "最高" : "低"}</span><ChevronDown className="size-4" /></PromptInputButton>
          {!active && <PromptInputButton aria-label="表情" className="size-8"><Smile /></PromptInputButton>}
          <PromptInputButton aria-label={active ? "静音" : "麦克风"} className={active ? "chat-composer__mute" : "chat-composer__microphone"}>{active ? <MicOff /> : <Mic />}</PromptInputButton>
          {hasDraft ? <PromptInputSubmit aria-label="发送" className="chat-composer__submit"><ArrowUp /></PromptInputSubmit> : active && !before ? <span aria-hidden="true" className="chat-composer__submit chat-composer__submit-placeholder" /> : null}
          {(active || !hasDraft) && <PromptInputButton aria-label={active ? "挂断" : "语音"} className="chat-composer__voice-mode" onClick={() => setActive(!active)} style={before && !narrow ? { width: 38, height: 38, minWidth: 38 } : undefined}>{active ? <PhoneOff /> : <AudioLines />}</PromptInputButton>}
        </InputGroupAddon>
      </PromptInput>
    </section>
  </main>;
}

createRoot(document.getElementById("root")!).render(<TooltipProvider><Preview /></TooltipProvider>);
