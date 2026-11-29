import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const indexCss = readFileSync(resolve(import.meta.dirname, "../../index.css"), "utf8");
const alignmentCss = readFileSync(
  resolve(import.meta.dirname, "../../styles/chat-answer-alignment.css"),
  "utf8",
);
const welcomeCss = readFileSync(
  resolve(import.meta.dirname, "new-chat-welcome.css"),
  "utf8",
);

describe("chat composer container-level responsive layout", () => {
  it("declares chat-pane as an inline-size container with narrow gutters", () => {
    expect(alignmentCss).toContain("container-name: chat-pane;");
    expect(alignmentCss).toContain("container-type: inline-size;");
    expect(alignmentCss).toContain("@container chat-pane (max-width: 800px)");
    expect(alignmentCss).toContain("@container chat-pane (max-width: 499px)");
    expect(alignmentCss).toContain("@container chat-pane (max-width: 339px)");
  });

  it("stacks expanded and narrow-container composers into independent body and toolbar rows", () => {
    expect(indexCss).toMatch(
      /\.chat-composer\.is-expanded\s+\[data-slot='input-group'\][\s\S]*?display:\s*grid;[\s\S]*?grid-template-areas:\s*"body body body"\s*"start \. end";/,
    );
    expect(indexCss).toContain("@container chat-pane (max-width: 499px)");
    expect(indexCss).toContain("@container chat-pane (max-width: 399px)");
    expect(indexCss).toContain("@container chat-pane (max-width: 339px)");
    expect(indexCss).toContain("grid-template-columns: var(--sidebar-width, 268px) minmax(260px, 1fr)");
  });

  it("adapts new chat welcome heading and dock width by chat-pane container width", () => {
    expect(welcomeCss).toContain("@container chat-pane (max-width: 499px)");
    expect(welcomeCss).toContain("@container chat-pane (max-width: 399px)");
    expect(welcomeCss).toContain("@container chat-pane (max-width: 339px)");
  });
});
