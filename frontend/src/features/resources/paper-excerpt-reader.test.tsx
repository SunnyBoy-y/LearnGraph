import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PaperExcerptReader } from "./paper-excerpt-reader";

afterEach(cleanup);
const excerpts = [
  { locator: "page:3", content: "Exact introduction\n  Original whitespace." },
  { locator: "page:7", content: "Evidence for retrieval" },
  { locator: "page:10", content: "Limitations and results" },
];
const props = { excerpts, url: "https://example.org/paper.pdf#old", title: "Paper", hash: "a".repeat(64), truncated: true };

describe("paper excerpt reader", () => {
  it("navigates sparse physical pages without claiming missing pages were read", () => {
    render(<PaperExcerptReader {...props} />);
    expect(screen.getByRole("link", { name: "第 3 页" })).toHaveAttribute("href", "https://example.org/paper.pdf#page=3");
    expect(screen.getByText("3 页有片段")).toBeInTheDocument();
    expect(screen.getByText("内容已截断")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "上一片段" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "下一片段" }));
    expect(screen.getByRole("link", { name: "第 7 页" })).toHaveAttribute("href", "https://example.org/paper.pdf#page=7");
    expect(screen.queryByText(excerpts[0].content)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下一片段" }));
    expect(screen.getByRole("button", { name: "下一片段" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "上一片段" }));
    expect(screen.getByText(excerpts[1].content)).toBeInTheDocument();
  });

  it("filters returned excerpts, exposes no-result state and restores the selected page", () => {
    render(<PaperExcerptReader {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "下一片段" }));
    const search = screen.getByRole("searchbox", { name: "搜索正文片段" });
    fireEvent.change(search, { target: { value: "LIMITATIONS" } });
    expect(screen.getByRole("link", { name: "第 10 页" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("1 / 3 页匹配");
    fireEvent.change(search, { target: { value: "absent" } });
    expect(screen.getByText("没有匹配的正文片段")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一片段" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "清除片段搜索" }));
    expect(screen.getByRole("link", { name: "第 7 页" })).toBeInTheDocument();
  });

  it("resets navigation when a different paper replaces the current record", () => {
    const view = render(<PaperExcerptReader {...props} />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
    view.rerender(<PaperExcerptReader {...props} hash="new-document" excerpts={[{ locator: "page:2", content: "New paper" }]} />);
    expect(screen.getByRole("searchbox")).toHaveValue("");
    expect(screen.getByRole("link", { name: "第 2 页" })).toBeInTheDocument();
    expect(within(screen.getByRole("region")).getByText("New paper")).toBeInTheDocument();
  });

  it("does not create unsafe links or invent page numbers for malformed locators", () => {
    const view = render(<PaperExcerptReader {...props} url="javascript:alert(1)" />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    view.rerender(<PaperExcerptReader {...props} excerpts={[{ locator: "section:intro", content: "No physical page" }, { locator: "page:0", content: "Invalid page" }]} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText("没有匹配的正文片段")).toBeInTheDocument();
  });
});
