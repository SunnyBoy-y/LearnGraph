import { CodeBlock } from "@/components/ai-elements/code-block";
import { resolveCodeLanguage } from "@/lib/code-language";
import "./code-file-viewer.css";

// Bound tokenization and DOM work for generated/minified files. Large files
// remain readable; range previews can highlight each bounded section.
const MAX_HIGHLIGHT_LENGTH = 512 * 1024;
const MAX_HIGHLIGHT_LINES = 20_000;

export function CodeFileViewer({ text, filename, mimeType }: {
  text: string;
  filename: string;
  mimeType?: string;
}) {
  const language = resolveCodeLanguage(filename, mimeType);
  if (!language || text.length > MAX_HIGHLIGHT_LENGTH || text.split("\n", MAX_HIGHLIGHT_LINES + 1).length > MAX_HIGHLIGHT_LINES) {
    return <pre className="m-0 max-h-[calc(100svh-12rem)] overflow-auto bg-muted/20 p-4 text-xs leading-5"><code>{text}</code></pre>;
  }
  return <CodeBlock className="code-file-viewer" code={text} language={language} showLineNumbers />;
}
