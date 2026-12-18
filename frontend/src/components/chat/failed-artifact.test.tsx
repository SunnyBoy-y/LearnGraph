import "@/test/pdfjs-polyfills";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import * as files from "@/api/files";
import * as desktopFiles from '@/api/desktop-files';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ChatStreamPartRenderer } from "@/components/chat/chat-stream-part-renderer";
import { ThinkingChain } from "@/components/chat/thinking-chain";
import { groupPartsForDisplay } from "@/features/chat/chat-message-parts";
import type { MessagePart } from "@/types/sessions";

function MessageParts({ parts }: { parts: MessagePart[] }) {
  return groupPartsForDisplay(parts).map((segment) => {
    const children = segment.parts.map((part) => <ChatStreamPartRenderer key={part.id} part={part} />);
    return segment.kind === "chain" ? (
      <ThinkingChain key="chain" chainParts={segment.parts} messageStatus="completed">
        {children}
      </ThinkingChain>
    ) : <div key="answer" data-testid="answer">{children}</div>;
  });
}

describe('native file references', () => {
  it.each(['owner', 'different'])('restricts folder actions to the original chat: %s', async session => {
    const open = vi.spyOn(desktopFiles, 'openNativeDirectory').mockResolvedValue({ opened: true });
    open.mockClear();
    render(<MemoryRouter initialEntries={['/sessions/' + session]}>
      <Routes><Route path="/sessions/:sessionId" element={<ChatStreamPartRenderer part={{
        id: 'local', type: 'sandbox_artifact', status: 'completed', sequence: 0,
        data: { kind: 'file', runtime_mode: 'windows_native', local_reference: true, chat_session_id: 'owner',
                title: 'Setup.exe', path: 'out/Setup.exe', size_bytes: 104857600 },
      }} />} /></Routes>
    </MemoryRouter>);
    expect(await screen.findByText('out/Setup.exe')).toBeVisible();
    expect(screen.queryByRole('button', { name: /下载|预览/ })).toBeNull();
    if (session === 'owner') {
      await userEvent.click(screen.getByRole('button', { name: '打开所在目录' }));
      expect(open).toHaveBeenCalledWith('owner', 'out');
    } else {
      expect(screen.queryByRole('button', { name: '打开所在目录' })).toBeNull();
      expect(open).not.toHaveBeenCalled();
    }
    open.mockRestore();
  });

  it('renders macOS local file references with the same folder-only action', async () => {
    const open = vi.spyOn(desktopFiles, 'openNativeDirectory').mockResolvedValue({ opened: true });
    open.mockClear();
    render(<MemoryRouter initialEntries={['/sessions/owner']}>
      <Routes><Route path="/sessions/:sessionId" element={<ChatStreamPartRenderer part={{
        id: 'local-mac', type: 'sandbox_artifact', status: 'completed', sequence: 0,
        data: { kind: 'file', runtime_mode: 'macos_native', local_reference: true, chat_session_id: 'owner',
                title: 'LearnGraph-arm64.dmg', path: 'out/LearnGraph-arm64.dmg', size_bytes: 104857600 },
      }} />} /></Routes>
    </MemoryRouter>);
    expect(await screen.findByText('out/LearnGraph-arm64.dmg')).toBeVisible();
    expect(screen.queryByRole('button', { name: /下载|预览/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '打开所在目录' }));
    expect(open).toHaveBeenCalledWith('owner', 'out');
    open.mockRestore();
  });
});

describe("failed artifact presentation", () => {
  it("hides failed image and publication attempts until the thinking chain is opened", async () => {
    const download = vi.spyOn(files, "downloadFile");
    const { container } = render(<MessageParts parts={[
      { id: "file", type: "sandbox_artifact", status: "failed", sequence: 0,
        data: { title: "bridge-test", kind: "file", file_id: "unpublished", error_message: "产物发布失败：文件不存在" } },
      { id: "image", type: "image", status: "failed", sequence: 1,
        data: { title: "bridge-probe", file_id: "unpublished-image", error_message: "图片服务超时" } },
    ]} />);
    expect(screen.queryByText(/bridge-test/)).not.toBeInTheDocument();
    expect(screen.queryByText(/bridge-probe/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("answer")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "展开思维链条" }));
    expect(screen.getByText("产物生成失败 · bridge-test")).toBeVisible();
    expect(screen.getByText("图片生成失败 · bridge-probe")).toBeVisible();
    expect(screen.getByText("产物发布失败：文件不存在")).toBeVisible();
    expect(screen.getByText("图片服务超时")).toBeVisible();
    expect(screen.queryByRole("button", { name: /下载|预览|放大/ })).not.toBeInTheDocument();
    expect(container.querySelector("figure, iframe, img")).toBeNull();
    expect(download).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "收起思维链条" }));
    expect(screen.queryByText(/bridge-probe/)).not.toBeInTheDocument();
  });

  it("keeps the successful retry visible while the failed attempt stays folded", () => {
    render(<MessageParts parts={[
      { id: "failed", type: "image", status: "failed", sequence: 0, data: { title: "第一次尝试" } },
      { id: "success", type: "image", status: "completed", sequence: 1,
        data: { title: "重试结果", url: "data:image/png;base64,iVBORw0KGgo=" } },
    ]} />);
    expect(within(screen.getByTestId("answer")).getByRole("img", { name: "重试结果" })).toBeVisible();
    expect(screen.queryByText(/第一次尝试/)).not.toBeInTheDocument();
  });
});
