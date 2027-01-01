import { describe, expect, it } from "vitest";
import { canPrepareChatAudio, canSendNativeAudio, classifyNonAgentAttachment, isVideoNameOrMime } from "./chat-attachment-policy";
import type { ProviderModelCapabilities } from "@/types/providers";

const enabled = { capabilities: { supports_audio_input: true } as ProviderModelCapabilities };
const official = "https://api.openai.com/v1";

describe("image attachment conversion candidates", () => {
  it.each(["heic", "HEIF", "avif", "BMP", "ico", "jfif", "jpe", "apng", "tiff"])(
    "lets the backend inspect .%s with no useful browser MIME", (ext) => {
      for (const mime of [undefined, "", "application/octet-stream"]) {
        expect(classifyNonAgentAttachment({ name: `photo.${ext}`, mime, asrAvailable: false, requireReady: true }).ok).toBe(true);
      }
    },
  );

  it("retains binary and script restrictions despite an image label", () => {
    for (const name of ["photo.jpg.exe", "IMG.HEIC.cmd", "photo.bin"]) {
      expect(classifyNonAgentAttachment({ name, mime: "image/heic", asrAvailable: false }).ok).toBe(false);
    }
  });
});

describe("direct audio attachment routing", () => {
  it('allows transcoding only with a compatible native MP3 transport', () => {
    const provider = { provider_type: 'qwen', base_url: 'https://dashscope.aliyuncs.com' } as const;
    for (const name of ['clip.flac', 'clip.ogg', 'clip.m4a', 'clip.aac']) {
      expect(canPrepareChatAudio(provider, enabled, name)).toBe(true);
      expect(canPrepareChatAudio(provider, undefined, name)).toBe(false);
    }
    for (const name of ['clip.silk', 'clip.cmd']) expect(canPrepareChatAudio(provider, enabled, name, 'audio/wav')).toBe(false);
    expect(canPrepareChatAudio(provider, enabled, 'clip.mp4', 'video/mp4')).toBe(false);
  });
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
