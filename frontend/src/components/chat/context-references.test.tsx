import "@/test/pdfjs-polyfills";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithProviders } from "@/test/render";
import type { MessagePart } from "@/types/sessions";
import { AnswerParts } from "./answer-parts";

function attachment(filename: string, relation?: string): MessagePart {
  return { id: filename, type: "attachment", status: "completed", data: { filename, file_id: filename, relation } };
}

describe("answer context references", () => {
  it("collapses references by default and keeps ordinary attachments visible", () => {
    const first = attachment("课件.pdf", "context_reference");
    const second = attachment("操作手册.pdf", "context_reference");
    const ordinary = attachment("练习.pdf");
    const { rerender } = renderWithProviders(<AnswerParts parts={[first, second, ordinary]} />);

    const trigger = screen.getByRole("button", { name: "回答引用的上下文 2 个文件" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("课件.pdf")).not.toBeInTheDocument();
    expect(screen.getByText("练习.pdf")).toBeVisible();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "预览 课件.pdf" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "下载 操作手册.pdf" })).toBeEnabled();

    const third = attachment("补充材料.pdf", "context_reference");
    rerender(<AnswerParts parts={[first, second, third, ordinary]} />);
    expect(trigger).toHaveAccessibleName("回答引用的上下文 3 个文件");
    expect(screen.getByText("补充材料.pdf")).toBeVisible();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("补充材料.pdf")).not.toBeInTheDocument();
    expect(screen.getByText("练习.pdf")).toBeVisible();
  });
});
