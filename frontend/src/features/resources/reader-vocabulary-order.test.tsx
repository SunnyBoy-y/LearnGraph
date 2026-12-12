import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";

const marks = ["bank", "loan", "river", "walk", "read"].map((text, index) => ({
  ...readerVocabularyNotes[0], id: "order-" + index, text, page: index + 1, note: "Personal meaning " + index,
  vocabulary: { ...readerVocabularyNotes[0].vocabulary!, context: "Saved context around " + text + " here." },
}));
const shuffle = () => screen.getByRole("button", { name: "打乱后续词句", exact: true });
const next = () => fireEvent.click(screen.getByRole("button", { name: "下一条词句", exact: true }));
const previous = () => fireEvent.click(screen.getByRole("button", { name: "上一条词句", exact: true }));
const title = (text: string) => screen.getByRole("heading", { name: text, exact: true });
const tab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0, ctrlKey: false });
const retry = () => fireEvent.click(screen.getByRole("button", { name: "本轮再练", exact: true }));
const props = () => ({ onClose: vi.fn(), onNavigate: vi.fn() });

describe("opt-in self-review order", () => {
  it("starts in source order without using randomness", () => {
    const random = vi.spyOn(Math, "random");
    render(<ReaderVocabularyReview marks={marks} {...props()} />);
    expect(shuffle()).toBeEnabled();
    for (const mark of marks) { expect(title(mark.text)).toBeInTheDocument(); next(); }
    expect(random).not.toHaveBeenCalled();
  });

  it("preserves the revealed current note, source identity and retry choice without writes", () => {
    const callbacks = props();
    render(<ReaderVocabularyReview marks={marks.slice(0, 4)} {...callbacks} sourceLabel={mark => "File " + mark.page} />);
    fireEvent.click(screen.getByRole("button", { name: "查看释义" })); retry();
    const writes = vi.spyOn(Storage.prototype, "setItem");
    vi.spyOn(Math, "random").mockReturnValue(0);
    fireEvent.click(shuffle());
    expect(title("bank")).toBeInTheDocument();
    expect(screen.getByText(marks[0].note!)).toBeInTheDocument();
    expect(screen.getByText("File 1 · 第 1 页")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "本轮再练" })).toHaveAttribute("aria-pressed", "true");
    for (const text of ["river", "walk", "loan"]) { next(); expect(title(text)).toBeInTheDocument(); }
    fireEvent.click(screen.getByRole("button", { name: "定位原文" }));
    expect(callbacks.onNavigate).toHaveBeenCalledWith(marks[1]);
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(["拼写回忆", "语境填空"])("preserves the current %s input, result and viewed flags", mode => {
    render(<ReaderVocabularyReview marks={marks} {...props()} />);
    tab(mode);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "unfinished" } });
    fireEvent.submit(screen.getByRole("form"));
    fireEvent.click(screen.getByRole("button", { name: mode === "拼写回忆" ? "查看原词" : "查看原选区" }));
    if (mode === "语境填空") fireEvent.click(screen.getByRole("button", { name: "查看个人释义提示" }));
    const statuses = screen.getAllByRole("status").map(element => element.textContent);
    fireEvent.click(shuffle());
    expect(screen.getByRole("textbox")).toBe(input);
    expect(input).toHaveValue("unfinished");
    expect(title("bank")).toBeInTheDocument();
    expect(screen.getAllByRole("status").map(element => element.textContent)).toEqual(expect.arrayContaining(statuses.filter(Boolean)));
    if (mode === "语境填空") expect(screen.getByText("本条已查看释义提示")).toBeInTheDocument();
    next();
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.queryByRole("heading", { name: "bank", exact: true })).not.toBeInTheDocument();
  });

  it("keeps the entire prefix and disables when fewer than two later notes remain", () => {
    render(<ReaderVocabularyReview marks={marks.slice(0, 4)} {...props()} />);
    next();
    vi.spyOn(Math, "random").mockReturnValue(0);
    fireEvent.click(shuffle());
    expect(title("loan")).toBeInTheDocument();
    previous(); expect(title("bank")).toBeInTheDocument();
    next(); expect(title("loan")).toBeInTheDocument();
    next(); expect(title("walk")).toBeInTheDocument(); expect(shuffle()).toBeDisabled();
    next(); expect(title("river")).toBeInTheDocument(); expect(shuffle()).toBeDisabled();
  });

  it.each([1, 2])("offers no enabled shuffle for %i notes", count => {
    render(<ReaderVocabularyReview marks={marks.slice(0, count)} {...props()} />);
    expect(shuffle()).toBeDisabled();
  });

  it("keeps retry order separate and returns to the same snapshot in the shuffled all-notes order", () => {
    render(<ReaderVocabularyReview marks={marks.slice(0, 4)} {...props()} />);
    for (let index = 0; index < 4; index++) { retry(); next(); }
    for (let index = 0; index < 3; index++) previous();
    vi.spyOn(Math, "random").mockReturnValue(0);
    fireEvent.click(shuffle());
    fireEvent.click(screen.getByRole("button", { name: "重练已选（4）" }));
    next(); expect(title("loan")).toBeInTheDocument(); previous();
    fireEvent.click(shuffle());
    next(); expect(title("river")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回全部词句" }));
    expect(title("river")).toBeInTheDocument(); expect(screen.getByText("2 / 4")).toBeInTheDocument();
    next(); expect(title("walk")).toBeInTheDocument();
  });

  it("prunes removed snapshots and appends a returning note instead of resurrecting its old order", () => {
    const callbacks = props();
    const view = render(<ReaderVocabularyReview marks={marks.slice(0, 4)} {...callbacks} />);
    vi.spyOn(Math, "random").mockReturnValue(0);
    fireEvent.click(shuffle());
    view.rerender(<ReaderVocabularyReview marks={[marks[0], marks[1], marks[3]]} {...callbacks} />);
    view.rerender(<ReaderVocabularyReview marks={marks.slice(0, 4)} {...callbacks} />);
    for (const text of ["walk", "loan", "river"]) { next(); expect(title(text)).toBeInTheDocument(); }
  });

  it("keeps duplicate raw IDs and identical saved occurrences separate", () => {
    const copies = [marks[0], { ...marks[1], id: marks[0].id }, { ...marks[0] }, marks[2]];
    render(<ReaderVocabularyReview marks={copies} {...props()} />);
    vi.spyOn(Math, "random").mockReturnValue(0);
    fireEvent.click(shuffle());
    for (const [index, text] of ["bank", "bank", "river", "loan"].entries()) {
      expect(title(text)).toBeInTheDocument(); expect(screen.getByText((index + 1) + " / 4")).toBeInTheDocument(); next();
    }
  });

  it("clears the order on reopen and exposes English controls", () => {
    applyLocale("en-US");
    const callbacks = props();
    const view = render(<ReaderVocabularyReview marks={marks} {...callbacks} />);
    vi.spyOn(Math, "random").mockReturnValue(0);
    fireEvent.click(screen.getByRole("button", { name: "Shuffle remaining notes" }));
    view.unmount();
    render(<ReaderVocabularyReview marks={marks} {...callbacks} />);
    fireEvent.click(screen.getByRole("button", { name: "Next vocabulary note" }));
    expect(title("loan")).toBeInTheDocument();
  });
});
