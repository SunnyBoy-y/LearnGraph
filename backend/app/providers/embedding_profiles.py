from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Literal

EmbeddingRole = Literal["query", "document", "raw"]

_CJK_RE = re.compile(r"[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]")


@dataclass(frozen=True, slots=True)
class EmbeddingModelProfile:
    family: str
    max_tokens: int
    supports_dimensions: bool
    default_batch_size: int
    query_instruction: str = ""
    document_instruction: str = ""
    query_task: str = ""
    document_task: str = ""


def resolve_embedding_profile(
    model_id: str,
    *,
    base_url: str = "",
    provider_type: str = "",
) -> EmbeddingModelProfile:
    """Infer safe limits, instruction prefixes, and protocol defaults for an embedding model."""

    name = (model_id or "").strip().casefold()
    # Strip provider prefixes such as "BAAI/bge-m3", "ollama/nomic-embed-text:latest"
    short = name.rsplit("/", 1)[-1].split(":", 1)[0]
    url = (base_url or "").casefold()

    is_dashscope = "dashscope" in url or "aliyuncs.com" in url
    is_ollama = provider_type in {"ollama", "ollama_embedding"} or "11434" in url

    default_batch = 10 if is_dashscope else (16 if is_ollama else 32)

    if "qwen3-embedding" in short or "qwen3_embedding" in short:
        return EmbeddingModelProfile(
            family="qwen3_embedding",
            max_tokens=8192,
            supports_dimensions=True,
            default_batch_size=default_batch,
            query_instruction="Instruct: Given a web search or memory query, retrieve relevant passages that answer or relate to the query\nQuery: ",
            document_instruction="",
        )

    if "text-embedding-v3" in short or "text-embedding-v4" in short:
        return EmbeddingModelProfile(
            family="qwen_v3_v4",
            max_tokens=8192,
            supports_dimensions=True,
            default_batch_size=10 if is_dashscope else default_batch,
        )

    if "text-embedding-3-" in short:
        return EmbeddingModelProfile(
            family="openai_v3",
            max_tokens=8191,
            supports_dimensions=True,
            default_batch_size=10 if is_dashscope else 64,
        )

    if "text-embedding-ada-002" in short or "ada-002" in short:
        return EmbeddingModelProfile(
            family="openai_ada",
            max_tokens=8191,
            supports_dimensions=False,
            default_batch_size=10 if is_dashscope else 64,
        )

    if "gemini-embedding" in short or "text-embedding-004" in short:
        return EmbeddingModelProfile(
            family="gemini",
            max_tokens=2048,
            supports_dimensions=True,
            default_batch_size=default_batch,
        )

    if "bge-m3" in short:
        return EmbeddingModelProfile(
            family="bge_m3",
            max_tokens=8192,
            supports_dimensions=False,
            default_batch_size=default_batch,
        )

    if "bge-" in short and ("-zh" in short or "zh-" in short or "chinese" in short):
        return EmbeddingModelProfile(
            family="bge_zh",
            max_tokens=512,
            supports_dimensions=False,
            default_batch_size=default_batch,
            query_instruction="为这个句子生成表示以用于检索相关文章：",
            document_instruction="",
        )

    if "bge-" in short:
        return EmbeddingModelProfile(
            family="bge_en",
            max_tokens=512,
            supports_dimensions=False,
            default_batch_size=default_batch,
            query_instruction="Represent this sentence for searching relevant passages: ",
            document_instruction="",
        )

    if "e5-" in short or short.startswith("e5") or "multilingual-e5" in short:
        return EmbeddingModelProfile(
            family="e5",
            max_tokens=512,
            supports_dimensions=False,
            default_batch_size=default_batch,
            query_instruction="query: ",
            document_instruction="passage: ",
        )

    if "nomic-embed" in short:
        return EmbeddingModelProfile(
            family="nomic",
            max_tokens=2048 if is_ollama else 8192,
            supports_dimensions=("v1.5" in short or "v2" in short),
            default_batch_size=default_batch,
            query_instruction="search_query: ",
            document_instruction="search_document: ",
        )

    if "mxbai-embed" in short:
        return EmbeddingModelProfile(
            family="mxbai",
            max_tokens=512,
            supports_dimensions=False,
            default_batch_size=default_batch,
            query_instruction="Represent this sentence for searching relevant passages: ",
            document_instruction="",
        )

    if "m3e" in short or "minilm" in short or "paraphrase-" in short:
        return EmbeddingModelProfile(
            family="small_512",
            max_tokens=512,
            supports_dimensions=False,
            default_batch_size=default_batch,
        )

    if "gte-" in short:
        return EmbeddingModelProfile(
            family="gte",
            max_tokens=8192 if ("qwen" in short or "multilingual" in short) else 512,
            supports_dimensions=False,
            default_batch_size=default_batch,
        )

    if "jina-embeddings-v3" in short or "jina-embeddings-v4" in short:
        return EmbeddingModelProfile(
            family="jina_v3",
            max_tokens=8192,
            supports_dimensions=True,
            default_batch_size=default_batch,
            query_task="retrieval.query",
            document_task="retrieval.passage",
        )

    if "embedding-3" in short and ("zhipu" in url or "bigmodel.cn" in url or short == "embedding-3"):
        return EmbeddingModelProfile(
            family="zhipu_v3",
            max_tokens=8192,
            supports_dimensions=True,
            default_batch_size=16,
        )

    if "embedding-2" in short and ("zhipu" in url or "bigmodel.cn" in url or short == "embedding-2"):
        return EmbeddingModelProfile(
            family="zhipu_v2",
            max_tokens=512,
            supports_dimensions=False,
            default_batch_size=16,
        )

    if "doubao-embedding" in short or "doubao_embedding" in short:
        return EmbeddingModelProfile(
            family="doubao",
            max_tokens=4096,
            supports_dimensions=True,
            default_batch_size=16,
        )

    if "voyage-" in short:
        return EmbeddingModelProfile(
            family="voyage",
            max_tokens=32000 if "voyage-3" in short or "voyage-code-3" in short else 16000,
            supports_dimensions=("voyage-3" in short or "voyage-code-3" in short),
            default_batch_size=32,
        )

    if "embed-multilingual-v3" in short or "embed-english-v3" in short or "embed-v4" in short:
        return EmbeddingModelProfile(
            family="cohere",
            max_tokens=512 if "v3" in short else 8192,
            supports_dimensions="v4" in short,
            default_batch_size=32,
        )

    if "snowflake-arctic-embed" in short:
        return EmbeddingModelProfile(
            family="snowflake_arctic",
            max_tokens=512,
            supports_dimensions=False,
            default_batch_size=default_batch,
            query_instruction="Represent this sentence for searching relevant passages: ",
            document_instruction="",
        )

    if "bce-embedding" in short or "embo-01" in short:
        return EmbeddingModelProfile(
            family="bce_or_minimax",
            max_tokens=4096 if "embo-01" in short else 512,
            supports_dimensions=False,
            default_batch_size=default_batch,
        )

    return EmbeddingModelProfile(
        family="generic",
        max_tokens=2048,
        supports_dimensions=False,
        default_batch_size=default_batch,
    )


def estimate_embedding_tokens(text: str) -> int:
    """Conservative cross-lingual token estimate without requiring model-specific tokenizers."""
    if not text:
        return 0
    cjk_count = len(_CJK_RE.findall(text))
    other_count = len(text) - cjk_count
    # CJK chars can tokenize into 1–2 tokens (avg ~1.3–1.5); code/URLs/symbols can reach ~0.6+ tokens/char.
    return max(1, int(cjk_count * 1.5 + other_count * 0.6) + 1)


def truncate_text_for_tokens(text: str, max_tokens: int) -> str:
    """Truncate ``text`` cleanly so its estimated tokens stay within ``max_tokens``."""
    cleaned = (text or "").strip()
    if not cleaned or max_tokens <= 0:
        return ""
    if estimate_embedding_tokens(cleaned) <= max_tokens:
        return cleaned

    low, high = 0, len(cleaned)
    while low < high:
        mid = (low + high + 1) // 2
        if estimate_embedding_tokens(cleaned[:mid]) <= max_tokens:
            low = mid
        else:
            high = mid - 1
    truncated = cleaned[:low].rstrip()
    # Avoid cutting an ASCII word in half when enough text remains.
    if truncated and len(truncated) < len(cleaned) and not _CJK_RE.match(truncated[-1]):
        last_space = truncated.rfind(" ")
        if last_space > int(len(truncated) * 0.7):
            truncated = truncated[:last_space].rstrip()
    return truncated or cleaned[:max(1, low)]


def prepare_embedding_inputs(
    texts: list[str],
    *,
    profile: EmbeddingModelProfile,
    role: EmbeddingRole = "raw",
    query_instruction: str | None = None,
    document_instruction: str | None = None,
    max_tokens_override: int | None = None,
) -> list[str]:
    """Apply model-specific instruction prefix and token-safe truncation."""
    if not texts:
        return []
    instruction = ""
    if role == "query":
        instruction = (
            query_instruction
            if query_instruction is not None
            else profile.query_instruction
        )
    elif role == "document":
        instruction = (
            document_instruction
            if document_instruction is not None
            else profile.document_instruction
        )
    instruction = str(instruction or "")
    token_budget = max(
        32,
        (max_tokens_override or profile.max_tokens)
        - estimate_embedding_tokens(instruction)
        - 16,
    )
    prepared: list[str] = []
    for raw in texts:
        body = (raw or "").strip() or " "
        if instruction and body.startswith(instruction):
            body = body[len(instruction) :].strip() or " "
        clipped = truncate_text_for_tokens(body, token_budget) or " "
        prepared.append(f"{instruction}{clipped}" if instruction else clipped)
    return prepared


def capabilities_instruction_overrides(
    capabilities: dict[str, Any] | None,
) -> tuple[str | None, str | None]:
    """Return explicit instruction overrides when set in provider capabilities."""
    if not isinstance(capabilities, dict):
        return None, None
    q = capabilities.get("embedding_query_instruction")
    d = capabilities.get("embedding_document_instruction")
    return (
        str(q) if isinstance(q, str) and q.strip() else None,
        str(d) if isinstance(d, str) and d.strip() else None,
    )
