import { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  ExternalLink,
  FileText,
  Loader2,
  Pause,
  Play,
  X,
} from "lucide-react";

import {
  cancelDocumentScan,
  pauseDocumentScan,
  resumeDocumentScan,
  type DocumentScanState,
} from "@/api/files";
import "./document-scan-progress.css";

const STATUS_LABEL: Record<DocumentScanState["status"], string> = {
  running: "扫描中",
  paused: "已暂停",
  completed: "已完成",
  cancelled: "已取消",
  incomplete: "未完整覆盖",
};

export function DocumentScanProgress({
  initialScan,
}: {
  initialScan: DocumentScanState;
}) {
  const snapshot = JSON.stringify(initialScan);
  const [actionResult, setActionResult] = useState<{ snapshot: string; scan: DocumentScanState }>();
  const scan = actionResult?.snapshot === snapshot ? actionResult.scan : initialScan;
  const [busy, setBusy] = useState(false);

  const canPause = scan.status === "running";
  const canResume = scan.status === "paused";
  const canCancel = scan.status === "running" || scan.status === "paused";

  async function handleAction(action: "pause" | "resume" | "cancel") {
    setBusy(true);
    try {
      const next =
        action === "pause"
          ? await pauseDocumentScan(scan.scan_id)
          : action === "resume"
            ? await resumeDocumentScan(scan.scan_id)
            : await cancelDocumentScan(scan.scan_id);
      setActionResult({ snapshot, scan: next });
    } finally {
      setBusy(false);
    }
  }

  const pct = Math.max(0, Math.min(100, scan.progress_percent ?? 0));

  return (
    <div className="doc-scan-card" data-testid="document-scan-progress">
      <div className="doc-scan-header">
        <div className="doc-scan-title-group">
          <FileText size={14} aria-hidden="true" />
          <span className="doc-scan-filename" title={scan.filename}>
            {scan.filename}
          </span>
          <span className={`doc-scan-badge doc-scan-badge--${scan.status}`}>
            {STATUS_LABEL[scan.status] ?? scan.status}
          </span>
        </div>
        <div className="doc-scan-actions">
          {canPause ? (
            <button
              type="button"
              className="doc-scan-icon-btn"
              title="暂停扫描"
              aria-label="暂停扫描"
              disabled={busy}
              onClick={() => handleAction("pause")}
            >
              <Pause size={12} />
            </button>
          ) : null}
          {canResume ? (
            <button
              type="button"
              className="doc-scan-icon-btn"
              title="继续扫描"
              aria-label="继续扫描"
              disabled={busy}
              onClick={() => handleAction("resume")}
            >
              <Play size={12} />
            </button>
          ) : null}
          {canCancel ? (
            <button
              type="button"
              className="doc-scan-icon-btn"
              title="取消扫描"
              aria-label="取消扫描"
              disabled={busy}
              onClick={() => handleAction("cancel")}
            >
              <X size={12} />
            </button>
          ) : null}
        </div>
      </div>

      <div className="doc-scan-metrics">
        <span className="doc-scan-percent">{pct}%</span>
        <span className="doc-scan-counts">
          {scan.covered_chunks} / {scan.total_chunks} 分块 · {scan.completed_batches} / {scan.total_batches} 批次
        </span>
      </div>

      <div className="doc-scan-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className="doc-scan-bar-fill" style={{ width: `${pct}%` }} />
      </div>

      {Array.isArray(scan.batches) && scan.batches.length > 0 ? (
        <div className="doc-scan-batches">
          {scan.batches.slice(0, 8).map((batch) => {
            const cite = batch.citations?.[0];
            return (
              <div className="doc-scan-batch-row" key={batch.batch_index}>
                {batch.status === "completed" ? (
                  <CheckCircle2 size={13} className="text-emerald-600" aria-hidden="true" />
                ) : batch.status === "in_progress" && scan.status === "running" ? (
                  <Loader2 size={13} className="animate-spin text-sky-600" aria-hidden="true" />
                ) : batch.status === "failed" ? (
                  <AlertCircle size={13} className="text-destructive" aria-hidden="true" />
                ) : (
                  <Circle size={13} className="text-muted-foreground" aria-hidden="true" />
                )}
                <span className="doc-scan-batch-label" title={batch.label}>
                  {batch.label}
                </span>
                <span className="doc-scan-batch-range">
                  {batch.locator_start === batch.locator_end
                    ? batch.locator_start
                    : `${batch.locator_start}..${batch.locator_end}`}
                </span>
                {cite ? (
                  <a
                    href={cite}
                    className="doc-scan-cite-link"
                    title="跳转至原文"
                  >
                    <span>原文</span>
                    <ExternalLink size={11} />
                  </a>
                ) : (
                  <span />
                )}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
