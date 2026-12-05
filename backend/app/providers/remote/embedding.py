from __future__ import annotations

import json
import re
from typing import Any

import httpx

from app.providers.embedding_profiles import (
    EmbeddingModelProfile,
    EmbeddingRole,
    prepare_embedding_inputs,
    resolve_embedding_profile,
)
from app.providers.remote.openai import (
    ProviderHTTPError,
    ProviderTimeoutError,
    merge_provider_request_headers,
    normalize_openai_api_base_url,
)

# Conservative upper bound per HTTP request; adapted per provider/model profile.
_DEFAULT_MAX_BATCH_SIZE = 10

_DIMENSION_ERROR_RE = re.compile(
    r"dimension|dimensions|extra_forbidden|unexpected.*field|unknown.*parameter",
    re.IGNORECASE,
)
_BATCH_ERROR_RE = re.compile(
    r"batch|too many|at most|max(?:imum)?\s*(?:input|batch|items|array)|length.*input",
    re.IGNORECASE,
)
_CONTEXT_ERROR_RE = re.compile(
    r"context\s*length|maximum\s*context|too\s*long|token|exceeds\s*(?:the\s*)?(?:max|limit)",
    re.IGNORECASE,
)


class OpenAICompatibleEmbeddingProvider:
    """``POST {base}/embeddings`` adapter for OpenAI-compatible endpoints."""

    def __init__(
        self,
        *,
        provider_id: str,
        model_id: str,
        base_url: str,
        api_key: str,
        timeout_seconds: float = 30.0,
        extra_headers: dict[str, str] | None = None,
        transport: httpx.BaseTransport | None = None,
        remote_capability: bool = True,
        dimensions: int | None = None,
        query_instruction: str | None = None,
        document_instruction: str | None = None,
        provider_type: str = "",
    ) -> None:
        self.provider_id = provider_id
        self.model_id = model_id
        self.available = True
        self.remote_capability = remote_capability
        # Token usage of the most recent embed() call, in the same shape the
        # chat adapters use so BillingService can record it uniformly.
        self.last_usage: dict[str, int] = {}
        self.dimensions: int | None = dimensions
        self.query_instruction = query_instruction
        self.document_instruction = document_instruction
        self._base_url = normalize_openai_api_base_url(base_url)
        self._api_key = api_key
        self._timeout_seconds = timeout_seconds
        self._extra_headers = dict(extra_headers or {})
        self._transport = transport
        self.profile: EmbeddingModelProfile = resolve_embedding_profile(
            model_id, base_url=self._base_url, provider_type=provider_type
        )
        self._batch_size = max(1, self.profile.default_batch_size or _DEFAULT_MAX_BATCH_SIZE)
        self._dimensions_supported: bool | None = (
            True if self.profile.supports_dimensions else None
        )
        self._task_supported: bool | None = (
            True if (self.profile.query_task or self.profile.document_task) else False
        )

    def _effective_dimensions(self) -> int | None:
        if self.dimensions is None:
            return None
        if self._dimensions_supported is False:
            return None
        return self.dimensions

    def _effective_task(self, role: EmbeddingRole) -> str | None:
        if self._task_supported is False:
            return None
        if role == "query":
            return self.profile.query_task or None
        if role == "document":
            return self.profile.document_task or None
        return None

    def _post_embeddings_batch(
        self,
        client: httpx.Client,
        batch: list[str],
        *,
        allow_dimensions: bool = True,
        role: EmbeddingRole = "raw",
        allow_task: bool = True,
    ) -> tuple[list[list[float]], int]:
        payload_body: dict[str, Any] = {"model": self.model_id, "input": batch}
        dims = self._effective_dimensions() if allow_dimensions else None
        if dims is not None:
            payload_body["dimensions"] = dims
        task_value = self._effective_task(role) if allow_task else None
        if task_value is not None:
            payload_body["task"] = task_value

        try:
            response = client.post(f"{self._base_url}/embeddings", json=payload_body)
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError("Embedding request timed out") from exc
        except httpx.HTTPError as exc:
            raise ProviderHTTPError(f"Embedding request failed: {exc}") from exc

        if not response.is_success:
            detail = response.text[:300]
            if response.status_code in {400, 413, 422}:
                if allow_dimensions and dims is not None and _DIMENSION_ERROR_RE.search(detail):
                    self._dimensions_supported = False
                    return self._post_embeddings_batch(
                        client, batch, allow_dimensions=False, role=role, allow_task=allow_task
                    )
                if allow_task and task_value is not None and re.search(
                    r"task|extra_forbidden|unexpected.*field|unknown.*parameter", detail, re.IGNORECASE
                ):
                    self._task_supported = False
                    return self._post_embeddings_batch(
                        client, batch, allow_dimensions=allow_dimensions, role=role, allow_task=False
                    )
                if len(batch) > 1 and _BATCH_ERROR_RE.search(detail):
                    mid = max(1, len(batch) // 2)
                    self._batch_size = min(self._batch_size, mid)
                    left_vecs, left_toks = self._post_embeddings_batch(
                        client, batch[:mid], allow_dimensions=allow_dimensions, role=role, allow_task=allow_task
                    )
                    right_vecs, right_toks = self._post_embeddings_batch(
                        client, batch[mid:], allow_dimensions=allow_dimensions, role=role, allow_task=allow_task
                    )
                    return left_vecs + right_vecs, left_toks + right_toks
                if _CONTEXT_ERROR_RE.search(detail):
                    shrunk = [
                        (text[: max(64, int(len(text) * 0.6))].rstrip() or " ")
                        if len(text) > 64
                        else text
                        for text in batch
                    ]
                    if shrunk != batch:
                        return self._post_embeddings_batch(
                            client, shrunk, allow_dimensions=allow_dimensions, role=role, allow_task=allow_task
                        )
            raise ProviderHTTPError(
                f"Embedding provider returned HTTP {response.status_code}: {detail}"
            )

        try:
            payload = response.json()
        except json.JSONDecodeError as exc:
            raise ProviderHTTPError("Embedding provider returned invalid JSON") from exc

        tokens = 0
        usage = payload.get("usage")
        if isinstance(usage, dict):
            reported = usage.get("prompt_tokens", usage.get("total_tokens"))
            if isinstance(reported, (int, float)) and not isinstance(reported, bool):
                tokens = int(reported)

        items = payload.get("data")
        if not isinstance(items, list) or len(items) != len(batch):
            raise ProviderHTTPError(
                "Embedding provider returned a mismatched data array"
            )
        ordered = sorted(
            items,
            key=lambda item: item.get("index", 0) if isinstance(item, dict) else 0,
        )
        vectors: list[list[float]] = []
        for item in ordered:
            vector = item.get("embedding") if isinstance(item, dict) else None
            if not isinstance(vector, list) or not vector:
                raise ProviderHTTPError(
                    "Embedding provider returned an empty embedding"
                )
            vectors.append([float(value) for value in vector])
        return vectors, tokens

    def embed(
        self,
        texts: list[str],
        *,
        role: EmbeddingRole | str = "raw",
        query_instruction: str | None = None,
        document_instruction: str | None = None,
    ) -> list[list[float]]:
        normalized_role: EmbeddingRole = (
            role if role in {"query", "document", "raw"} else "raw"
        )
        prepared = prepare_embedding_inputs(
            texts,
            profile=self.profile,
            role=normalized_role,
            query_instruction=(
                query_instruction
                if query_instruction is not None
                else self.query_instruction
            ),
            document_instruction=(
                document_instruction
                if document_instruction is not None
                else self.document_instruction
            ),
        )
        self.last_usage = {}
        if not prepared:
            return []
        input_tokens = 0
        vectors: list[list[float]] = []
        with httpx.Client(
            headers=merge_provider_request_headers(
                api_key=self._api_key,
                extra_headers=self._extra_headers,
            ),
            timeout=self._timeout_seconds,
            transport=self._transport,
        ) as client:
            start = 0
            while start < len(prepared):
                step = max(1, self._batch_size)
                batch = prepared[start : start + step]
                batch_vectors, batch_tokens = self._post_embeddings_batch(
                    client, batch, role=normalized_role
                )
                vectors.extend(batch_vectors)
                input_tokens += batch_tokens
                start += len(batch)
        if input_tokens:
            self.last_usage = {"input_tokens": input_tokens, "output_tokens": 0}
        return vectors
