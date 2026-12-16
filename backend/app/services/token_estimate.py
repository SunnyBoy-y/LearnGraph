from __future__ import annotations

import re

# Count the original CJK ranges in C, without retaining user prompts in a cache.
_CJK = re.compile(r"[\u2e80-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff00-\uffef\U00020000-\U0002ffff]+")


def estimate_tokens(text: str) -> int:
    """CJK-aware heuristic token estimate (no tokenizer dependency).

    Modern tokenizers (Qwen, DeepSeek, GPT, Claude) encode a CJK character as
    roughly one token, while English averages ~4 characters per token. The
    historical ``len(text) / 4`` heuristic therefore underestimated Chinese
    input several-fold, letting prompt budgets overflow the provider's real
    context window. Counting CJK characters at 1 token each keeps the estimate
    conservative for budget decisions without pulling in a tokenizer wheel.
    """

    if not text:
        return 1
    if text.isascii():
        return (len(text) + 3) // 4
    cjk = len(text) - len(_CJK.sub("", text))
    other = len(text) - cjk
    return max(1, cjk + (other + 3) // 4)
