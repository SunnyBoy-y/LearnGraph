import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { audioStudyTranscript as record } from "@/test/fixtures/audio-study";
import { applyLocale } from "@/lib/i18n";
import { AudioTranscriptPanel } from "./audio-transcript-panel";

const defaults = () => ({
  record,
  loading: false,
  error: null,
  retrying: false,
  onReload: vi.fn(),
  transcribing: false,
  onTranscribe: vi.fn(),
  providerState: "available" as const,
});

describe("AudioTranscriptPanel", () => {
  it("starts with the unmodified transcript visible and transcribes only on explicit request", async () => {
    const props = defaults();
    render(<AudioTranscriptPanel {...props} />);
    expect(screen.getByRole("tab", { name: "文稿", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(/The library opens at nine/).textContent).toBe(record.transcript);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(props.onTranscribe).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "重新转写" }));
    expect(props.onTranscribe).toHaveBeenCalledOnce();
  });

  it("removes reference text from the DOM while blind, preserves the draft across modes, and reveals only on request", async () => {
    const props = defaults();
    render(<AudioTranscriptPanel {...props} />);
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    expect(document.body).not.toHaveTextContent(record.transcript.split("\n")[0]);
    fireEvent.change(screen.getByRole("textbox", { name: "我的听写" }), { target: { value: "My independent answer." } });
    await userEvent.click(screen.getByRole("button", { name: "核对文稿" }));
    expect(screen.getByRole("region", { name: "ASR 参考文稿" }).textContent).toBe(record.transcript);
    expect(screen.getByRole("textbox", { name: "我的听写" })).toHaveValue("My independent answer.");
    await userEvent.click(screen.getByRole("button", { name: "继续盲听" }));
    expect(document.body).not.toHaveTextContent(record.transcript.split("\n")[0]);
    await userEvent.click(screen.getByRole("tab", { name: "文稿", exact: true }));
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    expect(screen.getByRole("textbox", { name: "我的听写" })).toHaveValue("My independent answer.");
    expect(document.body).not.toHaveTextContent(record.transcript.split("\n")[0]);
    expect(props.onTranscribe).not.toHaveBeenCalled();
    expect(props.onReload).not.toHaveBeenCalled();
  });

  it("keeps the draft during refetches and hides a changed reference until it is checked", async () => {
    const props = defaults();
    const { rerender } = render(<AudioTranscriptPanel {...props} />);
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    fireEvent.change(screen.getByRole("textbox", { name: "我的听写" }), { target: { value: "Keep my answer." } });
    await userEvent.click(screen.getByRole("button", { name: "核对文稿" }));
    rerender(<AudioTranscriptPanel {...props} record={{ ...record }} />);
    expect(screen.getByRole("region", { name: "ASR 参考文稿" })).toBeInTheDocument();
    rerender(<AudioTranscriptPanel {...props} record={{ ...record, transcript: "A revised ASR result." }} />);
    expect(screen.queryByText("A revised ASR result.")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "我的听写" })).toHaveValue("Keep my answer.");
    await userEvent.click(screen.getByRole("button", { name: "核对文稿" }));
    expect(screen.getByText("A revised ASR result.")).toBeInTheDocument();
  });

  it.each(["missing", "realtime-only"] as const)("allows saved transcript practice with provider state %s", async (providerState) => {
    render(<AudioTranscriptPanel {...defaults()} providerState={providerState} />);
    expect(screen.getByText(/The library opens at nine/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新转写" })).toBeDisabled();
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    expect(screen.getByRole("textbox", { name: "我的听写" })).toBeEnabled();
  });

  it.each(["queued", "running"] as const)("shows %s work without creating duplicate transcription requests", async (status) => {
    const props = defaults();
    render(<AudioTranscriptPanel {...props} record={{ ...record, status, transcript: "" }} />);
    expect(screen.queryByRole("tab", { name: "盲听", exact: true })).not.toBeInTheDocument();
    const action = screen.getByRole("button", { name: status === "queued" ? "等待转写" : "正在转写" });
    expect(action).toBeDisabled();
    await userEvent.click(action);
    expect(props.onTranscribe).not.toHaveBeenCalled();
  });

  it("shows loading, empty, and failed states without inventing a practice reference", () => {
    const props = defaults();
    const { rerender } = render(<AudioTranscriptPanel {...props} record={undefined} loading />);
    expect(screen.getByText("正在读取转写记录…")).toBeInTheDocument();
    rerender(<AudioTranscriptPanel {...props} record={{ ...record, transcript: " \n " }} />);
    expect(screen.getByText("尚无转写文稿。")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "盲听", exact: true })).not.toBeInTheDocument();
    rerender(<AudioTranscriptPanel {...props} record={{ ...record, status: "failed", error_code: "asr_failed", error_message: "Provider unavailable" }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("asr_failed · Provider unavailable");
    expect(screen.getByRole("button", { name: "重试转写" })).toBeEnabled();
  });

  it("preserves a saved transcript during a read error and keeps reload separate from transcription", async () => {
    const props = defaults();
    render(<AudioTranscriptPanel {...props} error={new Error("Temporary read failure")} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Temporary read failure");
    expect(screen.getByText(/The library opens at nine/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(props.onReload).toHaveBeenCalledOnce();
    expect(props.onTranscribe).not.toHaveBeenCalled();
  });

  it("resets temporary practice state when the owning file key changes", async () => {
    const props = defaults();
    const { rerender } = render(<AudioTranscriptPanel key="first-file" {...props} />);
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    fireEvent.change(screen.getByRole("textbox", { name: "我的听写" }), { target: { value: "First file's draft." } });
    rerender(<AudioTranscriptPanel key="second-file" {...props} record={{ ...record, file_id: "second-file" }} />);
    expect(screen.getByRole("tab", { name: "文稿", exact: true })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    expect(screen.getByRole("textbox", { name: "我的听写" })).toHaveValue("");
  });

  it("supports English practice controls and keyboard mode switching", async () => {
    applyLocale("en-US");
    render(<AudioTranscriptPanel {...defaults()} />);
    const read = screen.getByRole("tab", { name: "Transcript", exact: true });
    read.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Blind listening", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("textbox", { name: "My dictation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check transcript" })).toBeInTheDocument();
  });
});
