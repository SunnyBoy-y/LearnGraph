import { describe, expect, it } from "vitest";
import { englishReadingFile, englishReadingRevision } from "@/test/fixtures/english-reading";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { resolveReaderMarkLink } from "./reader-mark-link";

describe("source-verified vocabulary navigation", () => {
  const mark = readerVocabularyNotes[0];
  it("resolves only the local mark's source-bound page/rectangle", () => {
    expect(resolveReaderMarkLink(englishReadingFile, [mark], mark.id, 2, [englishReadingRevision])).toEqual({ status: "ready", mark, rect: mark.rects[0] });
  });
  it("does not guess after missing, duplicate, out-of-range or stale source anchors", () => {
    expect(resolveReaderMarkLink(englishReadingFile, [], mark.id, 2, [englishReadingRevision]).status).toBe("missing");
    expect(resolveReaderMarkLink(englishReadingFile, [mark, mark], mark.id, 2, [englishReadingRevision]).status).toBe("ambiguous");
    expect(resolveReaderMarkLink(englishReadingFile, [{ ...mark, page: 8 }], mark.id, 2, [englishReadingRevision]).status).toBe("out-of-range");
    expect(resolveReaderMarkLink({ ...englishReadingFile, sha256: "different-file" }, [mark], mark.id, 2, [englishReadingRevision]).status).toBe("unverified");
    expect(resolveReaderMarkLink(englishReadingFile, [mark], mark.id, 2, []).status).toBe("unverified");
  });
  it("does not reuse a revision from another workspace/file or invent missing geometry", () => {
    expect(resolveReaderMarkLink(englishReadingFile, [mark], mark.id, 2, [{ ...englishReadingRevision, workspace_id: "other" }]).status).toBe("unverified");
    expect(resolveReaderMarkLink(englishReadingFile, [mark], mark.id, 2, [{ ...englishReadingRevision, file_id: "other" }]).status).toBe("unverified");
    expect(resolveReaderMarkLink(englishReadingFile, [{ ...mark, rects: [{ x: -1, y: 0, width: 1, height: 1 }] }], mark.id, 2, [englishReadingRevision])).toMatchObject({ status: "ready", rect: undefined });
  });
});
