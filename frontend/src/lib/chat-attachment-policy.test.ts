import { describe, expect, it } from "vitest";
import { canSendNativeAudio, classifyNonAgentAttachment, isVideoNameOrMime } from "./chat-attachment-policy";
import type { ProviderModelCapabilities } from "@/types/providers";

const enabled = { capabilities: { supports_audio_input: true } as ProviderModelCapabilities };
const official = "https://api.openai.com/v1";

describe("direct audio attachment routing", () => {
  it.each([
    ["openai_responses", official, "clip.MP3", "", true],
    ["openai_responses", official, "clip.wav", "audio/wav", true],
    ["openai_responses", official, "clip.m4a", "audio/mp4", true],
    ["openai_responses", official, "clip.ogg", "audio/ogg", true],
    ["openai_responses", official, "clip.webm", "audio/webm; codecs=opus", true],
    ["openai_responses", official, "clip.webm", "video/webm", false],
    ["openai_responses", "https://relay.invalid/v1", "clip.mp3", "audio/mpeg", false],
    ["openai_compatible_chat", "https://relay.invalid", "clip.wav", "audio/wav", true],
    ["qwen", "https://dashscope.aliyuncs.com", "clip.mp3", "audio/mpeg", true],
    ["qwen", "https://dashscope.aliyuncs.com", "clip.ogg", "audio/ogg", false],
    ["codex_chatgpt", official, "clip.mp3", "audio/mpeg", false],
    ["anthropic_messages", official, "clip.mp3", "audio/mpeg", false],
  ] as const)("%s %s %s %s", (provider_type, base_url, name, mime, direct) => {
    const provider = { provider_type, base_url };
    const nativeAudio = canSendNativeAudio(provider, enabled, name, mime);
    expect(nativeAudio).toBe(direct);
    expect(canSendNativeAudio(provider, undefined, name, mime)).toBe(false);
    expect(classifyNonAgentAttachment({ name, mime, nativeAudio, asrAvailable: false }).ok)
      .toBe(direct || mime === "video/webm");
    expect(classifyNonAgentAttachment({ name, mime, nativeAudio, asrAvailable: true }).ok).toBe(true);
  });

  it("distinguishes audio WebM, allows server video routing and keeps the binary block", () => {
    expect(isVideoNameOrMime("clip.webm", "audio/webm")).toBe(false);
    expect(classifyNonAgentAttachment({ name: "clip.mp4", asrAvailable: false }).ok).toBe(true);
    expect(classifyNonAgentAttachment({ name: "binary.exe", mime: "audio/mpeg", nativeAudio: true, asrAvailable: true }).ok).toBe(false);
  });
});
