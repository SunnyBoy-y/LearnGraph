from __future__ import annotations

import json

import httpx

from app.providers.embedding_profiles import (
    estimate_embedding_tokens,
    prepare_embedding_inputs,
    resolve_embedding_profile,
)
from app.providers.remote.embedding import OpenAICompatibleEmbeddingProvider
from app.providers.remote.ollama import OllamaEmbeddingProvider
from app.services.memory_enhancement import (
    _calibrate_similarities,
    _record_embedding_failure,
    get_embedding_circuit_status,
    reset_embedding_circuit_breaker,
)


def test_embedding_profile_defaults_and_truncation():
    bge = resolve_embedding_profile("BAAI/bge-large-zh-v1.5")
    assert bge.max_tokens == 512
    assert bge.supports_dimensions is False
    assert "检索" in bge.query_instruction

    e5 = resolve_embedding_profile("intfloat/multilingual-e5-large")
    assert e5.query_instruction == "query: "
    assert e5.document_instruction == "passage: "

    qwen3 = resolve_embedding_profile("Qwen/Qwen3-Embedding-8B")
    assert qwen3.max_tokens == 8192
    assert qwen3.supports_dimensions is True
    assert "Instruct:" in qwen3.query_instruction

    long_cjk = "中文测试记忆内容。" * 200
    prepared = prepare_embedding_inputs([long_cjk], profile=bge, role="query")
    assert len(prepared) == 1
    assert prepared[0].startswith(bge.query_instruction)
    assert estimate_embedding_tokens(prepared[0]) <= 512


def test_openai_compatible_embedding_fallbacks():
    calls: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        calls.append(body)
        if "dimensions" in body:
            return httpx.Response(400, json={"error": {"message": "Unknown parameter: dimensions"}})
        if len(body["input"]) > 1:
            return httpx.Response(400, json={"error": {"message": "batch size must be at most 1"}})
        return httpx.Response(
            200,
            json={
                "data": [{"index": 0, "embedding": [0.1, 0.2, 0.3]}],
                "usage": {"prompt_tokens": 5},
            },
        )

    provider = OpenAICompatibleEmbeddingProvider(
        provider_id="p1",
        model_id="text-embedding-3-small",
        base_url="https://api.example.com/v1",
        api_key="sk-test",
        dimensions=512,
        transport=httpx.MockTransport(handler),
    )
    vectors = provider.embed(["hello", "world"], role="document")
    assert len(vectors) == 2
    assert vectors == [[0.1, 0.2, 0.3], [0.1, 0.2, 0.3]]
    assert provider.last_usage == {"input_tokens": 10, "output_tokens": 0}
    assert any("dimensions" in c for c in calls)
    assert provider._dimensions_supported is False


def test_ollama_embedding_falls_back_to_native_api_embed():
    seen_paths: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        if request.url.path.endswith("/v1/embeddings"):
            return httpx.Response(404, text="not found")
        body = json.loads(request.content.decode("utf-8"))
        assert body["truncate"] is True
        return httpx.Response(
            200,
            json={
                "embeddings": [[0.5, 0.5] for _ in body["input"]],
                "prompt_eval_count": 7,
            },
        )

    provider = OllamaEmbeddingProvider(
        provider_id="ollama-1",
        model_id="nomic-embed-text",
        base_url="http://127.0.0.1:11434/v1",
        transport=httpx.MockTransport(handler),
    )
    vectors = provider.embed(["记忆内容"], role="query")
    assert vectors == [[0.5, 0.5]]
    assert seen_paths == ["/v1/embeddings", "/api/embed"]
    assert provider.last_usage == {"input_tokens": 7, "output_tokens": 0}


def test_calibrate_similarities_and_circuit_observability():
    # Normal distribution stays untouched
    normal = _calibrate_similarities({"a": 0.8, "b": 0.2, "c": 0.1, "d": 0.05})
    assert normal["a"] == 0.8

    # High-baseline anisotropic distribution gets baseline-subtracted
    high = _calibrate_similarities({"a": 0.9, "b": 0.6, "c": 0.58, "d": 0.55})
    assert high["a"] < 0.9
    assert high["a"] > high["b"] > high["c"]
    assert "d" not in high

    reset_embedding_circuit_breaker(workspace_id="ws-test")
    _record_embedding_failure("ws-test", "prov-1", "m-1", RuntimeError("token limit exceeded"))
    status = get_embedding_circuit_status("ws-test", "prov-1", "m-1")
    assert status["tripped"] is True
    assert status["consecutive_failures"] == 1
    assert "token limit exceeded" in (status["last_error"] or "")
    reset_embedding_circuit_breaker(workspace_id="ws-test")
    assert get_embedding_circuit_status("ws-test", "prov-1", "m-1")["tripped"] is False


def test_extended_profiles_task_param_and_ollama_native_retries():
    zhipu_v2 = resolve_embedding_profile("embedding-2", base_url="https://open.bigmodel.cn/api/paas/v4")
    assert zhipu_v2.max_tokens == 512
    assert zhipu_v2.supports_dimensions is False

    doubao = resolve_embedding_profile("doubao-embedding-large")
    assert doubao.max_tokens == 4096
    assert doubao.supports_dimensions is True

    jina = resolve_embedding_profile("jinaai/jina-embeddings-v3")
    assert jina.query_task == "retrieval.query"
    assert jina.document_task == "retrieval.passage"

    # Jina task parameter sent and gracefully dropped on 400 Unknown parameter: task
    seen_tasks: list[str | None] = []

    def jina_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        seen_tasks.append(body.get("task"))
        if "task" in body:
            return httpx.Response(400, json={"error": {"message": "Unknown parameter: task"}})
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [0.2, 0.8]}]})

    jina_provider = OpenAICompatibleEmbeddingProvider(
        provider_id="p-jina",
        model_id="jinaai/jina-embeddings-v3",
        base_url="https://api.example.com/v1",
        api_key="sk-test",
        transport=httpx.MockTransport(jina_handler),
    )
    vecs = jina_provider.embed(["查询测试"], role="query")
    assert vecs == [[0.2, 0.8]]
    assert seen_tasks == ["retrieval.query", None]

    # Ollama native /api/embed splits oversized batch and shrinks context errors
    ollama_calls: list[int] = []

    def ollama_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/v1/embeddings"):
            return httpx.Response(404, text="not found")
        body = json.loads(request.content.decode("utf-8"))
        ollama_calls.append(len(body["input"]))
        if len(body["input"]) > 1:
            return httpx.Response(400, text="batch size too many items")
        if len(body["input"][0]) > 100:
            return httpx.Response(400, text="input exceeds context length")
        return httpx.Response(200, json={"embeddings": [[0.4, 0.6]]})

    ollama_provider = OllamaEmbeddingProvider(
        provider_id="ollama-2",
        model_id="nomic-embed-text",
        base_url="http://127.0.0.1:11434/v1",
        transport=httpx.MockTransport(ollama_handler),
    )
    out = ollama_provider.embed(["a" * 150, "short"], role="document")
    assert len(out) == 2
    assert ollama_calls[0] == 2


def test_fingerprint_isolation_chinese_tokens_and_semantic_usage():
    from app.services.memory_enhancement import _fingerprint_suffix
    from app.services.memory_retrieval import _tokens
    from app.services.memory_usage import memory_usage

    assert _fingerprint_suffix() == ""
    assert _fingerprint_suffix(dimensions=512) != _fingerprint_suffix(dimensions=1024)
    assert _fingerprint_suffix(query_instruction="q1:") != _fingerprint_suffix(query_instruction="q2:")

    tokens = _tokens("我喜欢用深色模式")
    assert "深色" in tokens
    assert "模式" in tokens

    decision = memory_usage(
        "换个主题",
        "用户偏爱极简设计",
        memory_type="preference",
        semantic=0.45,
    )
    assert decision.allowed is True
