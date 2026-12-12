import { afterEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "./client";
import { getPaperBibtex, importPaperDocument, listPaperDocuments, listPaperLibrary, readPaper, savePaper, searchPapers } from "./papers";

afterEach(() => vi.restoreAllMocks());

describe("scholarly API isolation", () => {
  it("uses independent authenticated workspace endpoints without general search", async () => {
    const post = vi.spyOn(apiClient, "post").mockResolvedValue({});
    const get = vi.spyOn(apiClient, "get").mockResolvedValue([]);
    await searchPapers({ query: "attention", provider: "openalex", year_from: 2023 });
    await readPaper({ provider: "arxiv", paper_id: "2401.12345v2", authorized_domains: ["arxiv.org"] });
    await savePaper({ provider: "arxiv", paper_id: "2401.12345v2", include_full_text: false });
    await listPaperLibrary();
    await getPaperBibtex("paper/1");
    expect(post.mock.calls.map((call) => call[0])).toEqual(["/papers/search", "/papers/read", "/papers/save"]);
    expect(get).toHaveBeenCalledWith("/papers/library");
    expect(get).toHaveBeenCalledWith("/papers/library/paper%2F1/bibtex");
  });
  it("imports an explicitly approved original with cancellation and without automatic POST retries", async () => {
    const post = vi.spyOn(apiClient, "post").mockResolvedValue({});
    const controller = new AbortController();
    const request = { provider: "arxiv" as const, paper_id: "2401.12345v1", authorized_domains: ["papers.example"] };
    await importPaperDocument(request, { signal: controller.signal });
    expect(post).toHaveBeenCalledExactlyOnceWith("/papers/import", request, { signal: controller.signal, timeoutMs: 90_000, noRetry: true });
  });
  it("lists original files through a source-scoped endpoint without any write request", async () => {
    const get = vi.spyOn(apiClient, "get").mockResolvedValue([]);
    const post = vi.spyOn(apiClient, "post");
    const controller = new AbortController();
    await listPaperDocuments("source/a", { signal: controller.signal });
    expect(get).toHaveBeenCalledExactlyOnceWith("/papers/library/source%2Fa/documents", { signal: controller.signal });
    expect(post).not.toHaveBeenCalled();
  });
});
