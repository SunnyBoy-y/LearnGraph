import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FilePreviewContent } from "./file-preview-content";
import { FilePreviewCanvas } from "./file-preview";
import { CodeFileViewer } from "./code-file-viewer";

async function expectHighlight(container: HTMLElement, language: string) {
  await waitFor(() => {
    const preview = container.querySelector(`.code-file-viewer[data-language="${language}"]`);
    expect(preview).toBeInTheDocument();
    const tokens = [...preview!.querySelectorAll<HTMLElement>("code > span > span")];
    expect(new Set(tokens.map(token => token.style.color)).size).toBeGreaterThan(1);
    expect(tokens.some(token => token.style.getPropertyValue("--shiki-dark"))).toBe(true);
    expect(preview!.querySelector("code > span")?.className).toContain("counter-increment");
  }, { timeout: 10_000 });
}

describe("code file previews with the real highlighter", () => {
  it("highlights code files, seekable sources and language switches with real grammars", async () => {
    for (const [filename, language, text] of [
      ["build_ordered_review.py", "python", '# Review generator\nfrom pathlib import Path\nroot = Path("outputs")\n'],
      ["App.tsx", "tsx", 'export const App = () => <main title="hello">{42}</main>;'],
      ["package.json", "json", '{"name": "LearnGraph", "enabled": true, "count": 42}'],
    ] as const) {
      const view = render(<FilePreviewContent blob={new Blob([text], { type: "text/plain" })} filename={filename} />);
      await expectHighlight(view.container, language);
      view.unmount();
    }

    const bytes = new TextEncoder().encode('def greet(name):\n    return "Hello " + name\n');
    const source = { size: bytes.length, read: async (begin: number, end: number) => bytes.slice(begin, end) };
    const seekable = render(<FilePreviewCanvas source={source} filename="large.py" />);
    await expectHighlight(seekable.container, "python");
    seekable.unmount();

    const text = 'value = "<img src=x onerror=alert(1)>"';
    const { container, rerender } = render(<FilePreviewContent blob={new Blob([text])} filename="first.py" />);
    await expectHighlight(container, "python");
    expect(container.querySelector("img")).toBeNull();
    rerender(<FilePreviewContent blob={new Blob(['{"second": true}'])} filename="second.json" />);
    await expectHighlight(container, "json");
    expect(container.textContent).not.toContain("onerror");
  }, 20_000);

  it("updates same-length code edits in the middle instead of reusing stale tokens", async () => {
    const edge = `# ${"context ".repeat(20)}\n`;
    const { container, rerender } = render(<CodeFileViewer text={`${edge}answer = 1\n${edge}`} filename="answer.py" />);
    await expectHighlight(container, "python");
    expect(container.querySelector("code")?.textContent).toContain("answer = 1");
    rerender(<CodeFileViewer text={`${edge}answer = 2\n${edge}`} filename="answer.py" />);
    await expectHighlight(container, "python");
    expect(container.querySelector("code")?.textContent).toContain("answer = 2");
    expect(container.querySelector("code")?.textContent).not.toContain("answer = 1");
  });

  it("retains plain text and bounds highlighting for oversized generated code", () => {
    const text = "first line\n  indentation\n";
    const { container, rerender } = render(<CodeFileViewer text={text} filename="notes.txt" />);
    expect(container.querySelector("code")?.textContent).toBe(text);
    expect(container.querySelector(".code-file-viewer")).toBeNull();
    const large = `# ${"a".repeat(512 * 1024)}`;
    rerender(<CodeFileViewer text={large} filename="generated.py" />);
    expect(container.querySelector("code")?.textContent).toBe(large);
    expect(container.querySelector(".code-file-viewer")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
