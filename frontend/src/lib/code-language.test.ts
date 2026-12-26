import { describe, expect, it } from "vitest";
import { resolveCodeLanguage } from "./code-language";
import { resolveFilePreviewKind } from "./file-preview";

describe("code file language detection", () => {
  it.each([
    ["work/build_ordered_review.py", "python"],
    ["C:\\work\\App.TSX", "tsx"],
    ["package.json", "json"], ["settings.jsonc", "jsonc"],
    ["compose.yml", "yaml"], ["main.rs", "rust"],
    ["Dockerfile", "dockerfile"], ["Dockerfile.dev", "dockerfile"],
    ["Makefile", "makefile"], [".env.local", "dotenv"],
  ])("recognizes %s despite a generic upload MIME", (filename, language) => {
    expect(resolveCodeLanguage(filename, "text/plain")).toBe(language);
    expect(resolveFilePreviewKind(filename, "application/octet-stream")).toBe("text");
  });

  it("uses a specific MIME when the filename has no language", () => {
    expect(resolveCodeLanguage("script", "Text/X-Python; charset=utf-8")).toBe("python");
    expect(resolveCodeLanguage("script", "application/javascript")).toBe("javascript");
    expect(resolveFilePreviewKind("script", "application/javascript")).toBe("text");
    expect(resolveCodeLanguage("main.py", "application/json")).toBe("python");
  });

  it.each(["notes.txt", "server.log", "unknown.xyz", "constructor", "__proto__"])("keeps %s as plain text", filename => {
    expect(resolveCodeLanguage(filename, "text/plain")).toBeUndefined();
  });
});
