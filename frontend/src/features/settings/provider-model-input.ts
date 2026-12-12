import { tx as translateUi } from '@/lib/i18n'
export function parseModelIds(text: string, existing: readonly string[] = []): string[] {
  const ids = [...new Set(text.split(/[\s,;，；]+/u).map((value) => value.trim()).filter(Boolean))];
  if (ids.some((id) => id.length > 160)) throw new Error(translateUi("单个模型ID不能超过160个字符", "A model ID cannot exceed 160 characters"));
  if (ids.length > 200) throw new Error(translateUi("一次最多添加200个模型", "You can add up to 200 models at a time"));
  const current = new Set(existing);
  return ids.filter((id) => !current.has(id));
}
