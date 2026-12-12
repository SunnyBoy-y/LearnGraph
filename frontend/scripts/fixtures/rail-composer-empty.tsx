import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { RailConversationComposer } from "@/features/chat/rail-conversation";
import "@/index.css";

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Preview() {
  const [value, setValue] = useState("");
  const [before, setBefore] = useState(new URLSearchParams(location.search).has("before"));
  const [dark, setDark] = useState(false);
  return (
    <div className={before ? "preview-before" : ""}>
      <style>{`
        body { margin: 0; }
        .preview-controls { display: flex; flex-wrap: wrap; gap: 20px; padding: 16px; border-bottom: 1px solid var(--border); }
        .preview-rail { display: flex; flex-direction: column; position: relative; width: min(100%, 600px); min-height: 500px; height: calc(100dvh - 110px); margin: auto; padding: 20px 16px; background: var(--background); }
        .preview-rail > p { text-align: center; color: var(--muted-foreground); }
        .preview-rail .chat-composer-dock { position: relative; inset: auto; transform: none; width: 100%; padding: 0; margin-top: auto; }
        .preview-before .rail-chat-composer [data-slot='input-group']:has(:disabled) { opacity: .5; }
      `}</style>
      <header className="preview-controls">
        <label><input type="checkbox" checked={before} onChange={event => setBefore(event.target.checked)} /> Before</label>
        <label><input type="checkbox" checked={dark} onChange={event => {
          setDark(event.target.checked);
          document.documentElement.classList.toggle("dark", event.target.checked);
        }} /> Dark</label>
        <span>LearnGraph / {before ? "Before (restored opacity rule)" : "After (actual component)"}</span>
      </header>
      <main className="chat-canvas-page preview-rail">
        <p>Empty side conversation</p>
        <RailConversationComposer
          value={value}
          onChange={setValue}
          onSubmit={() => setValue("")}
          onStop={() => {}}
          busy={false}
          label="Side conversation input"
          placeholder="Type a message..."
          sendLabel="Send"
          controls={<button className="chat-composer__mode" type="button" aria-label="Model">M</button>}
        />
      </main>
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(<QueryClientProvider client={client}><MemoryRouter><TooltipProvider><Preview /></TooltipProvider></MemoryRouter></QueryClientProvider>);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
