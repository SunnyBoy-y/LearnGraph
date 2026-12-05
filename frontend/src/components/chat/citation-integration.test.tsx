import "@/test/pdfjs-polyfills";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/test/render";
import { workspaceContextBridge } from "@/features/chat/workspace-context-bridge";
import { MessagePartRenderer } from "./message-part-renderer";
import type { MessagePart } from "@/types/sessions";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "ws-test" }),
}));

const textPart: MessagePart = {
  id: "text", type: "text", status: "completed", content: "结论[ref_1][ref_3]。代码 `array[1]`。",
};
const sourcePart: MessagePart = {
  id: "sources", type: "source_list", status: "completed", data: { results: [
    { index: 1, title: "Original title", url: "https://one.example/paper", site_name: "First source" },
    { index: 2, title: "Original title", url: "https://one.example/paper" },
    { index: 3, title: "Third title", url: "https://three.example/paper", site_name: "Third source" },
  ] },
};

describe("citation Markdown integration", () => {
  it("keeps original indexes despite duplicate source-list entries", async () => {
    renderWithProviders(<MessagePartRenderer part={textPart} siblingParts={[textPart, sourcePart]} />);
    const trigger = await screen.findByRole("button", { name: /First source，共 2/ });
    expect(trigger).toHaveAttribute("data-citation-ids", "1,3");
    expect(screen.getByText("array[1]")).toBeInTheDocument();
    fireEvent.click(trigger);
    expect(await screen.findByRole("link", { name: /Third source/ })).toHaveAttribute("href", "https://three.example/paper");
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("refreshes source metadata arriving after the text without changing the answer", async () => {
    const { rerender } = renderWithProviders(<MessagePartRenderer part={textPart} siblingParts={[textPart, sourcePart]} />);
    fireEvent.click(await screen.findByRole("button", { name: /First source/ }));
    const existingCard = await screen.findByRole("dialog");
    const updated: MessagePart = { ...sourcePart, data: { results: [
      { index: 1, title: "Updated title", url: "https://one.example/paper", site_name: "Updated publisher" },
      sourcePart.data!.results instanceof Array ? sourcePart.data!.results[2] : null,
    ] } };
    rerender(<MessagePartRenderer part={textPart} siblingParts={[textPart, updated]} streaming />);
    await screen.findByRole("button", { name: /Updated publisher/ });
    expect(await screen.findByRole("link", { name: /Updated title/ })).toHaveAttribute("href", "https://one.example/paper");
    expect(screen.getByRole("dialog")).toBe(existingCard);
    expect(screen.getByText("array[1]")).toBeInTheDocument();

    const resumedText = { ...textPart, content: `${textPart.content}\n\n恢复后的内容。` };
    rerender(<MessagePartRenderer part={resumedText} siblingParts={[resumedText, updated]} streaming />);
    expect(await screen.findByText("恢复后的内容。")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /Updated publisher/ }));
    const resumedCard = await screen.findByRole("dialog");

    rerender(<MessagePartRenderer part={resumedText} siblingParts={[resumedText, updated]} />);
    expect(await screen.findByRole("link", { name: /Updated title/ })).toHaveAttribute("href", "https://one.example/paper");
    expect(screen.getByRole("dialog")).toBe(resumedCard);
  });

  it("hides legacy provider IDs and only opens the URL supplied by a verified source", async () => {
    const raw = "\uE200cite\uE202turn923153search3\uE201";
    const legacy = { ...textPart, content: `旧结论${raw}。` };
    const { container, rerender } = renderWithProviders(<MessagePartRenderer part={legacy} siblingParts={[legacy, sourcePart]} />);
    await screen.findByText("旧结论。");
    expect(container).toHaveTextContent("旧结论。");
    expect(container).not.toHaveTextContent("turn923153search3");
    expect(container.querySelector("[data-citation-ids]")).toBeNull();
    const fresh = { ...textPart, content: `新结论${raw}（网页引用：3）。` };
    rerender(<MessagePartRenderer part={fresh} siblingParts={[fresh, sourcePart]} />);
    fireEvent.click(await screen.findByRole("button", { name: /Third source/ }));
    expect(await screen.findByRole("link", { name: /Third source/ })).toHaveAttribute("href", "https://three.example/paper");
  });

  it("opens the cited document at its locator in the workspace", async () => {
    const fileId = "12345678-1234-1234-1234-123456789012";
    const part: MessagePart = { ...textPart, content: `依据（依据文件：${fileId}，位置：paragraph:7）` };
    const docs: MessagePart = { ...sourcePart, data: { results: [
      { file_id: fileId, filename: "课程讲义.pdf", locator: "paragraph:7", chunk_id: "chunk-7" },
    ] } };
    renderWithProviders(<MessagePartRenderer part={part} siblingParts={[part, docs]} />);
    fireEvent.click(await screen.findByRole("button", { name: /课程讲义/ }));
    const navigate = vi.spyOn(workspaceContextBridge, "requestNavigateResource").mockImplementation(() => {});
    const card = await screen.findByRole("dialog");
    fireEvent.click(within(card).getByRole("button", { name: /课程讲义/ }));
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ fileId, locator: "paragraph:7" }));
  });
});
