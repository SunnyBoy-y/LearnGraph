import { tx as translateUi } from '@/lib/i18n'
export function questionTypeLabel(type: string): string {
  switch (type) {
    case "single_choice":
      return "单选";
    case "multiple_choice":
      return translateUi("多选", "Select multiple");
    case "true_false":
      return "判断";
    case "fill_blank":
      return "填空";
    case "short_answer":
      return translateUi("简答", "Short answer");
    case "mixed":
      return "混合";
    default:
      return translateUi("其他", "Other");
  }
}
