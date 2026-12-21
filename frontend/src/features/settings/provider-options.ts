import { tx as translateUi } from "@/lib/i18n";
import type { ProviderRole } from "@/types/providers";

/** 子序列式模糊匹配："glm5" 可命中 "glm-5.1"。 */
export function fuzzyMatchesModelId(text: string, query: string): boolean {
  let index = 0;
  for (const char of text) {
    if (index < query.length && char === query[index]) index += 1;
  }
  return index === query.length;
}

export const IMAGE_SEARCH_MODE_FILTERS: Array<{
  value: "all" | "text" | "image" | "both";
  label: string;
}> = [
  { value: "all", get label() { return translateUi("全部", "All") } },
  { value: "text", get label() { return translateUi("文搜图", "Text-to-image search") } },
  { value: "image", get label() { return translateUi("图搜图", "Reverse image search") } },
  { value: "both", get label() { return translateUi("都支持", "Both supported") } },
];

export function providerRoleLabel(role: ProviderRole) {
  switch (role) {
    case "model":
      return translateUi("模型", "Model");
    case "image_generation":
      return translateUi("图片生成", "Image generation");
    case "vision":
      return translateUi("识图 / 视觉", "Image understanding / vision");
    case "search":
      return translateUi("搜索", "Search");
    case "image_search":
      return translateUi("文搜图 / 图搜图", "Text / reverse image search");
    case "fetch":
      return "网页抓取";
    case "memory":
      return translateUi("共同记忆", "Shared memory");
    case "transcription":
      return translateUi("语音转写", "Transcription");
    case "tts":
      return translateUi("语音合成", "Text-to-speech");
    case "embedding":
      return "Embedding";
  }
}

export function deviceLogin(type: string) {
  return type === "github_copilot" || type === "codex_chatgpt";
}
