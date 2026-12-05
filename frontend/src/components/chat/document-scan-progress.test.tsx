import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import * as filesApi from "@/api/files";
import { DocumentScanProgress } from "./document-scan-progress";

const sampleScan: filesApi.DocumentScanState = {
  scan_id: "scan_0123456789abcdef01234567",
  file_id: "file-001",
  filename: "计算机网络.pdf",
  task: "build_knowledge_graph",
  status: "running",
  max_workers: 4,
  total_chunks: 1000,
  total_batches: 4,
  covered_chunks: 720,
  completed_batches: 2,
  failed_batches: 0,
  coverage_ratio: 0.72,
  progress_percent: 72,
  batches: [
    {
      batch_index: 0,
      label: "第 1 章 概述",
      chunk_start: 1,
      chunk_end: 250,
      locator_start: "page:1",
      locator_end: "page:250",
      estimated_tokens: 6000,
      status: "completed",
      citations: ["/w/ws-1/documents/file-001?chunk=c1"],
    },
    {
      batch_index: 1,
      label: "第 2 章 物理层与数据链路层",
      chunk_start: 251,
      chunk_end: 500,
      locator_start: "page:251",
      locator_end: "page:500",
      estimated_tokens: 6000,
      status: "completed",
      citations: ["/w/ws-1/documents/file-001?chunk=c2"],
    },
    {
      batch_index: 2,
      label: "第 3 章 网络层与路由",
      chunk_start: 501,
      chunk_end: 750,
      locator_start: "page:501",
      locator_end: "page:750",
      estimated_tokens: 6000,
      status: "in_progress",
      citations: ["/w/ws-1/documents/file-001?chunk=c3"],
    },
    {
      batch_index: 3,
      label: "第 4 章 传输层与 TCP",
      chunk_start: 751,
      chunk_end: 1000,
      locator_start: "page:751",
      locator_end: "page:1000",
      estimated_tokens: 6000,
      status: "pending",
      citations: ["/w/ws-1/documents/file-001?chunk=c4"],
    },
  ],
};

describe("DocumentScanProgress", () => {
  it("stops the running batch indicator when a newer scan snapshot is cancelled", () => {
    const { container, rerender } = render(<DocumentScanProgress initialScan={sampleScan} />);
    expect(container.querySelector(".animate-spin")).toBeInTheDocument();
    rerender(<DocumentScanProgress initialScan={{ ...sampleScan, status: "cancelled" }} />);
    expect(screen.getByText("已取消")).toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
  });

  it("renders scan coverage, batch rows, citation links, and pause/cancel controls", async () => {
    const pauseSpy = vi
      .spyOn(filesApi, "pauseDocumentScan")
      .mockResolvedValue({ ...sampleScan, status: "paused" });

    render(<DocumentScanProgress initialScan={sampleScan} />);

    expect(screen.getByText("计算机网络.pdf")).toBeInTheDocument();
    expect(screen.getByText("72%")).toBeInTheDocument();
    expect(screen.getByText("720 / 1000 分块 · 2 / 4 批次")).toBeInTheDocument();
    expect(screen.getByText("第 1 章 概述")).toBeInTheDocument();

    const citeLinks = screen.getAllByRole("link", { name: /原文/ });
    expect(citeLinks[0]).toHaveAttribute("href", "/w/ws-1/documents/file-001?chunk=c1");

    fireEvent.click(screen.getByRole("button", { name: "暂停扫描" }));
    await waitFor(() => expect(pauseSpy).toHaveBeenCalledWith(sampleScan.scan_id));
    expect(await screen.findByText("已暂停")).toBeInTheDocument();
  });
});
