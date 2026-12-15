import type { MessagePart } from "@/types/sessions";

// Preserve the answer id for boundary and artifact references on old messages.
export function splitLegacyOutput(part: MessagePart): MessagePart[] {
  const text = part.content;
  if (part.type !== "text" || !text || !/<think(?:ing)?>/i.test(text)) return [part];
  let code = "";
  const stack: string[] = [];
  let start = 0;
  let answer = "";
  for (const match of text.matchAll(/\\[\s\S]|`+|~{3,}|<\/?think(?:ing)?>/gi)) {
    const token = match[0].toLowerCase();
    const index = match.index!;
    if (stack.length) {
      if (token.startsWith("<t")) stack.push(`</${token.slice(1)}`);
      else if (token === stack.at(-1)) stack.pop();
      start = index + token.length;
    } else if (token.startsWith("`") || token.startsWith("~")) {
      if (!code) code = token;
      else if (token === code || (code.length >= 3 && token.startsWith(code))) code = "";
    } else if (!code && token.startsWith("<t")) {
      answer += text.slice(start, index);
      stack.push(`</${token.slice(1)}`);
      start = index + token.length;
    }
  }
  if (!start) return [part];
  if (!stack.length) answer += text.slice(start);
  return answer.trim() ? [{ ...part, content: answer, content_delta: undefined }] : [];
}
