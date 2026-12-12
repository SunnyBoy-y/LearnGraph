import { tx as translateUi } from '@/lib/i18n'
import type { SuggestedPrompt } from "@/types/sessions";

export const NEW_CHAT_EXAMPLE_PROMPTS: SuggestedPrompt[] = [
  { id: "empty-zh-1", get content() { return translateUi("我现在最应该先学什么？", "What should I learn first?") } },
  { id: "example-bayes", get content() { return translateUi("用奶茶店的故事，讲懂贝叶斯定理。", "Explain Bayes' theorem through a bubble tea shop story.") } },
  { id: "example-memory", get content() { return translateUi("如果把大脑比作电脑，记忆存在哪里？", "If the brain were a computer, where would memories be stored?") } },
  { id: "example-quantum", get content() { return translateUi("假如薛定谔的猫会说话，它会怎样解释量子叠加？", "How would Schrodinger's cat explain quantum superposition if it could talk?") } },
  { id: "example-map", get content() { return translateUi("把咖啡、工业革命和人工智能连成一张知识地图。", "Connect coffee, the Industrial Revolution and AI in a knowledge map.") } },
  { id: "example-python", get content() { return translateUi("带我用 Python 做一个猜数字小游戏，边玩边学。", "Help me build a number-guessing game in Python and learn as I play.") } },
  { id: "example-time", get content() { return translateUi("如果穿越到古代，我学过的哪些知识最有用？", "Which of the things I know would be most useful in ancient times?") } },
  { id: "example-debate", get content() { return translateUi("让牛顿和爱因斯坦辩论：时间对每个人都一样吗？", "Let Newton and Einstein debate: is time the same for everyone?") } },
  { id: "example-feynman", get content() { return translateUi("用费曼学习法带我学一个新概念，再出题考考我。", "Teach me a new concept using the Feynman technique, then quiz me.") } },
  { id: "example-internet", get content() { return translateUi("从按下发送键开始，一条消息怎样穿过互联网？", "How does a message travel across the internet after I press Send?") } },
  { id: "example-reading", get content() { return translateUi("推荐一个能在 20 分钟内学会、还能讲给朋友听的冷知识。", "Teach me something surprising in 20 minutes that I can share with friends.") } },
  { id: "example-plan", get content() { return translateUi("每天只有 15 分钟，帮我设计一个有趣的学习挑战。", "Design a fun learning challenge for just 15 minutes a day.") } },
];
