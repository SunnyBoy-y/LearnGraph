import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { csvParse } from "d3-dsv";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { downloadBlobInBrowser } from "@/lib/browser-download";
import { nativeDownloadSupported, nativeLargeDownloadSupported, saveBlobViaNative } from "@/lib/native-download";
import { englishReadingFile } from "@/test/fixtures/english-reading";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { ReaderMarksPanel } from "./reader-marks-panel";
import { buildVocabularyExport, vocabularyCsvCell } from "./reader-vocabulary-export";

vi.mock("@/lib/browser-download", () => ({ downloadBlobInBrowser: vi.fn() }));
vi.mock("@/lib/native-download", () => ({ saveBlobViaNative: vi.fn(async () => false), nativeDownloadSupported: vi.fn(() => false), nativeLargeDownloadSupported: vi.fn(() => false) }));

const date = new Date("2026-12-12T00:00:00Z");

describe("source-bearing vocabulary export data", () => {
  it("exports only recognized vocabulary fields and never changes source records", () => {
    const notes = [{ ...readerVocabularyNotes[0], unknown_secret: "exclude", vocabulary: { ...readerVocabularyNotes[0].vocabulary!, unknown_secret: "exclude" } },
      { id: "bookmark", kind: "bookmark" as const, page: 1, text: "Not vocabulary", rects: [] }];
    const original = JSON.stringify(notes);
    const result = buildVocabularyExport(englishReadingFile, notes, "json", date);
    const json = JSON.parse(result.content);
    expect(json).toMatchObject({ schema: "learngraph.vocabulary-export", version: 1, exported_at: date.toISOString(), source: { file_id: englishReadingFile.id, workspace_id: englishReadingFile.workspace_id, title: englishReadingFile.original_name, sha256: englishReadingFile.sha256 } });
    expect(json.notes).toHaveLength(1);
    expect(json.notes[0]).toEqual(readerVocabularyNotes[0]);
    expect(result.content).not.toContain("unknown_secret");
    expect(result.content).not.toContain("mastery");
    expect(JSON.stringify(notes)).toBe(original);
    expect(result.mime).toBe("application/json;charset=utf-8");
  });

  it("preserves exact text, personal meaning, context and rectangle values in JSON", () => {
    const note = { ...readerVocabularyNotes[0], text: " bank ", note: '=SUM(1,2)\nA "personal" meaning', rects: [{ x: 0, y: 0.12345, width: 0.3, height: 0.04 }] };
    const result = JSON.parse(buildVocabularyExport(englishReadingFile, [note], "json", date).content);
    expect(result.notes).toEqual([note]);
  });

  it("keeps identical words from distinct source contexts separate", () => {
    const first = readerVocabularyNotes[0];
    const second = { ...first, id: "another-context", page: 2, note: "河岸", vocabulary: { ...first.vocabulary!, context: "We sat on the bank of the river." } };
    const result = JSON.parse(buildVocabularyExport(englishReadingFile, [first, second], "json", date).content);
    expect(result.notes).toEqual([first, second]);
  });

  it.each(["=1+1", "+2", "-2", "@SUM(1)", " \t=1", "\nFormula", "＝1+1"])("prefixes risky spreadsheet text without changing JSON: %j", value => {
    expect(vocabularyCsvCell(value)).toBe(`'${value}`);
    const note = { ...readerVocabularyNotes[0], note: value };
    expect(JSON.parse(buildVocabularyExport(englishReadingFile, [note], "json", date).content).notes[0].note).toBe(value);
  });

  it("uses CSV formatting for quotes, commas and newlines and includes source identity", () => {
    const note = { ...readerVocabularyNotes[0], note: 'A "quoted", personal\nmeaning' };
    const result = buildVocabularyExport(englishReadingFile, [note], "csv", date);
    expect(result.content.startsWith("\uFEFF")).toBe(true);
    const rows = csvParse(result.content.slice(1));
    expect(rows).toHaveLength(1);
    expect(rows[0]["词句"]).toBe(note.text);
    expect(rows[0]["个人释义"]).toBe(note.note);
    expect(rows[0]["原文语境"]).toBe(note.vocabulary!.context);
    expect(rows[0]["来源文件"]).toBe(englishReadingFile.original_name);
    expect(rows[0]["文件 ID"]).toBe(englishReadingFile.id);
    expect(result.mime).toBe("text/csv;charset=utf-8");
  });

  it("uses a bounded leaf filename and handles an empty filtered export", () => {
    const result = buildVocabularyExport({ ...englishReadingFile, original_name: '../../CON:\\very*long?.pdf' }, [], "json", date);
    expect(result.filename).toMatch(/^learngraph-vocabulary-/);
    expect(result.filename).not.toMatch(/[\\/:*?<>|]/);
    expect(JSON.parse(result.content).notes).toEqual([]);
    expect(vocabularyCsvCell("ordinary text")).toBe("ordinary text");
  });
});

describe("explicit filtered vocabulary export", () => {
  beforeEach(() => {
    vi.mocked(saveBlobViaNative).mockReset().mockResolvedValue(false);
    vi.mocked(nativeDownloadSupported).mockReset().mockReturnValue(false);
    vi.mocked(nativeLargeDownloadSupported).mockReset().mockReturnValue(false);
    vi.mocked(downloadBlobInBrowser).mockReset();
  });
  function open() {
    return render(<ReaderMarksPanel sourceFile={englishReadingFile} marks={readerVocabularyNotes} currentPage={1}
      onNavigate={vi.fn()} onToggleBookmark={vi.fn()} onEditNote={vi.fn()} onRemove={vi.fn(() => true)} />);
  }

  it("previews only currently filtered notes, and cancel creates no download or write", async () => {
    open();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "loan" } });
    await userEvent.click(screen.getByRole("button", { name: "导出词句" }));
    expect(screen.getByRole("dialog", { name: "导出词句" })).toBeInTheDocument();
    expect(screen.getByText("bank", { selector: "[data-vocabulary-export-preview] *", exact: true })).toBeInTheDocument();
    expect(screen.queryByText("kept walking", { selector: "[data-vocabulary-export-preview] *", exact: true })).not.toBeInTheDocument();
    expect(saveBlobViaNative).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    expect(downloadBlobInBrowser).not.toHaveBeenCalled();
  });

  it("creates a download only on confirmation, preserving all notes", async () => {
    const original = JSON.stringify(readerVocabularyNotes);
    open();
    await userEvent.click(screen.getByRole("button", { name: "导出词句" }));
    await userEvent.click(screen.getByRole("button", { name: "开始导出", exact: true }));
    await waitFor(() => expect(downloadBlobInBrowser).toHaveBeenCalledOnce());
    expect(downloadBlobInBrowser).toHaveBeenCalledWith(expect.any(Blob), expect.stringMatching(/\.csv$/));
    expect(JSON.stringify(readerVocabularyNotes)).toBe(original);
  });

  it("keeps a native save failure visible and does not start a second browser download", async () => {
    vi.mocked(nativeDownloadSupported).mockReturnValue(true);
    open();
    await userEvent.click(screen.getByRole("button", { name: "导出词句" }));
    await userEvent.click(screen.getByRole("button", { name: "开始导出", exact: true }));
    await screen.findByRole("alert");
    expect(screen.getByRole("dialog", { name: "导出词句" })).toBeInTheDocument();
    expect(downloadBlobInBrowser).not.toHaveBeenCalled();
  });

  it("exports the selected JSON format through the native channel without a browser copy", async () => {
    vi.mocked(saveBlobViaNative).mockResolvedValue(true);
    open();
    await userEvent.click(screen.getByRole("button", { name: "导出词句" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "导出格式" }), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "JSON（原值与定位）" }), { key: "Enter" });
    await userEvent.click(screen.getByRole("button", { name: "开始导出", exact: true }));
    await waitFor(() => expect(saveBlobViaNative).toHaveBeenCalledOnce());
    expect(saveBlobViaNative).toHaveBeenCalledWith(expect.objectContaining({ type: "application/json;charset=utf-8" }), expect.stringMatching(/\.json$/));
    expect(downloadBlobInBrowser).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("does not export a note removed while the confirmation is open", async () => {
    const view = open();
    await userEvent.click(screen.getByRole("button", { name: "导出词句" }));
    view.rerender(<ReaderMarksPanel sourceFile={englishReadingFile} marks={[]} currentPage={1}
      onNavigate={vi.fn()} onToggleBookmark={vi.fn()} onEditNote={vi.fn()} onRemove={vi.fn(() => true)} />);
    expect(screen.getByRole("button", { name: "开始导出", exact: true })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("当前筛选：0 条词句");
    expect(saveBlobViaNative).not.toHaveBeenCalled();
  });

  it("retains confirmation after a browser error and allows one explicit retry", async () => {
    vi.mocked(downloadBlobInBrowser).mockImplementationOnce(() => { throw new Error("Download blocked"); });
    open();
    await userEvent.click(screen.getByRole("button", { name: "导出词句" }));
    await userEvent.click(screen.getByRole("button", { name: "开始导出", exact: true }));
    await screen.findByRole("alert");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "开始导出", exact: true }));
    await waitFor(() => expect(downloadBlobInBrowser).toHaveBeenCalledTimes(2));
  });
});
