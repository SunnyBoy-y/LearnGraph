import React from "react";
import ReactDOM from "react-dom/client";
import "./src/index.css";
import { DocumentScanProgress } from "./src/components/chat/document-scan-progress";
import type { DocumentScanState } from "./src/api/files";

const runningScan: DocumentScanState = {
  scan_id: "scan_0123456789abcdef01234567",
  file_id: "file-001",
  filename: "计算机网络（第8版）.pdf",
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
      label: "第 1 章 计算机网络概述",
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
      label: "第 3 章 网络层与路由协议",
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
      label: "第 4 章 传输层与 TCP 拥塞控制",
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

const completedScan: DocumentScanState = {
  ...runningScan,
  scan_id: "scan_fedcba9876543210fedcba98",
  filename: "算法导论-动态规划与图论.docx",
  status: "completed",
  covered_chunks: 1000,
  completed_batches: 4,
  coverage_ratio: 1.0,
  progress_percent: 100,
  batches: runningScan.batches.map((b) => ({ ...b, status: "completed" as const })),
};

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div style={{ maxWidth: 640, margin: "24px auto", padding: "0 12px", display: "flex", flexDirection: "column", gap: 16 }}>
      <DocumentScanProgress initialScan={runningScan} />
      <DocumentScanProgress initialScan={completedScan} />
    </div>
  </React.StrictMode>,
);
