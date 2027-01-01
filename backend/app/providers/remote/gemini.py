"""Gemini Developer API: native GenerateContent over HTTP and SSE."""
from __future__ import annotations

import json
import re
from collections.abc import Iterable
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

from app.providers.ports.model import ProviderChatMessage, ProviderStreamEvent, read_cache_count
from app.providers.remote.media_input import audio_data_url
from app.providers.remote.openai import (
    ProviderHTTPError, ProviderInvalidUrlError, ProviderResponseError, ProviderTimeoutError,
    ProviderTransportError, _StreamingHTTPProvider, merge_provider_request_headers, validate_http_base_url,
)


def gemini_base_url(base_url: str) -> str:
    try:
        root = validate_http_base_url(base_url)
        parsed = urlsplit(root)
        _ = parsed.port
    except (ProviderInvalidUrlError, ValueError):
        raise ProviderInvalidUrlError("Gemini requires a valid HTTP(S) base URL") from None
    if parsed.username is not None or parsed.query or parsed.fragment or '?' in root or '#' in root:
        raise ProviderInvalidUrlError("Use the API key field, not credentials or parameters in the Gemini URL")
    path = parsed.path.removesuffix('/models')
    if path.endswith('/openai'):
        raise ProviderInvalidUrlError("Use the Gemini native endpoint without /openai")
    if not path.endswith(('/v1beta', '/v1', '/v1alpha')):
        path += '/v1beta'
    return parsed._replace(path=path).geturl()


def _model_name(name: object) -> str:
    model = name.strip().removeprefix('models/') if isinstance(name, str) else ''
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', model):
        raise ProviderResponseError('Invalid Gemini model identifier')
    return model


def _check_http(response: httpx.Response) -> None:
    if not response.is_success:
        # Relays can echo request credentials or prompt text in errors.
        raise ProviderHTTPError(f'Gemini returned HTTP {response.status_code}', status_code=response.status_code)


def _read_json(response: httpx.Response) -> dict:
    _check_http(response)
    try:
        data = response.json()
    except ValueError as exc:
        raise ProviderResponseError('Gemini returned invalid JSON') from exc
    if not isinstance(data, dict):
        raise ProviderResponseError('Expected a Gemini response object')
    return data


def discover_gemini_models(
    *, base_url: str, api_key: str, extra_headers: dict[str, str] | None = None,
    transport: httpx.BaseTransport | None = None, timeout_seconds: float = 15.0,
) -> list[str]:
    url = f'{gemini_base_url(base_url)}/models'
    headers = merge_provider_request_headers(api_key=api_key, extra_headers=extra_headers, authorization_scheme='gemini')
    names: set[str] = set()
    seen: set[str] = set()
    params = {}
    try:
        with httpx.Client(headers=headers, timeout=timeout_seconds, transport=transport) as client:
            while True:
                data = _read_json(client.get(url, params=params))
                if not isinstance(data.get('models'), list):
                    raise ProviderResponseError('Gemini model list is missing models')
                for row in data['models']:
                    if not isinstance(row, dict):
                        raise ProviderResponseError('Invalid Gemini model entry')
                    methods = row.get('supportedGenerationMethods')
                    if methods is not None and not isinstance(methods, list):
                        raise ProviderResponseError('Invalid Gemini generation methods')
                    if methods is None or 'generateContent' in methods or 'streamGenerateContent' in methods:
                        names.add(_model_name(row.get('name')))
                token = data.get('nextPageToken')
                if token is None or token == '':
                    return sorted(names)
                if not isinstance(token, str) or not token.strip() or token in seen or len(seen) >= 99:
                    raise ProviderResponseError('Invalid Gemini model pagination')
                seen.add(token)
                params = {'pageToken': token}
    except httpx.TimeoutException as exc:
        raise ProviderTimeoutError('Gemini model discovery timed out') from exc
    except httpx.HTTPError as exc:
        raise ProviderTransportError('Gemini model discovery failed') from exc


def _schema(node: dict) -> dict:
    """Project the supported JSON Schema subset; validate the original locally."""
    result = {}
    for key, value in node.items():
        if key in {'properties', '$defs'}:
            result[key] = {name: _schema(child) for name, child in value.items()}
        elif key in {'items', 'additionalProperties'} and isinstance(value, dict):
            result[key] = _schema(value)
        elif key in {'anyOf', 'oneOf', 'prefixItems'}:
            result[key] = [_schema(child) for child in value]
        elif key == 'const':
            result['enum'] = [value]
        elif key in {'type', 'title', 'description', 'enum', 'minimum', 'maximum', 'format', 'required',
                     'minItems', 'maxItems', 'additionalProperties', '$ref', 'propertyOrdering'}:
            result[key] = value
    return result


def _declarations(tools: list[dict]) -> list[dict]:
    declarations = []
    for tool in tools:
        fn = tool.get('function', tool)
        if not isinstance(fn, dict) or not fn.get('name'):
            raise ProviderResponseError('Invalid Gemini function definition')
        declaration = {'name': fn['name'], 'description': fn.get('description') or ''}
        params = fn.get('parameters') or fn.get('input_schema')
        if params:
            declaration['parametersJsonSchema'] = _schema(params)
        declarations.append(declaration)
    return declarations


def _media(part: dict) -> dict:
    kind = part.get('type')
    if kind == 'input_audio':
        url = audio_data_url(part)
    elif kind in ('input_image', 'input_video'):
        url = part.get('image_url' if kind == 'input_image' else 'video_url')
    else:
        raise ProviderResponseError('Unsupported Gemini input part')
    header, _, data = url.partition(',') if isinstance(url, str) else ('', '', '')
    mime = header.removeprefix('data:').removesuffix(';base64')
    if (not data or header != f'data:{mime};base64'
            or not re.fullmatch(kind.removeprefix('input_') + r'/[\w.+-]+', mime)):
        raise ProviderResponseError('Gemini media requires an inline base64 data URL')
    return {'inlineData': {'mimeType': mime, 'data': data}}


def _function_call(call: dict) -> dict:
    fn = call.get('function') or {}
    raw = fn.get('arguments') or '{}'
    try:
        args = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError as exc:
        raise ProviderResponseError('Invalid Gemini function arguments') from exc
    if not fn.get('name') or not isinstance(args, dict):
        raise ProviderResponseError('Invalid Gemini function call')
    return {'name': fn['name'], 'args': args}


def _contents(messages: list[ProviderChatMessage], scope: str) -> dict:
    instructions, contents = [], []
    pending: dict[str, dict] = {}
    results: dict[str, dict] = {}
    for message in messages:
        if message.role == 'system':
            if message.content:
                instructions.append({'text': message.content})
            continue
        if message.role == 'tool':
            key = message.tool_call_id
            if key not in pending or key in results:
                raise ProviderResponseError('Unmatched Gemini function response')
            call = pending[key]
            response = {'name': call['name'], 'response': {'output': message.content or ''}}
            if call.get('id'):
                response['id'] = call['id']
            results[key] = {'functionResponse': response}
            if len(results) == len(pending):
                contents.append({'role': 'user', 'parts': [results[k] for k in pending]})
                pending.clear()
                results.clear()
            continue
        if pending:
            raise ProviderResponseError('Incomplete Gemini function responses')
        parts = [{'text': message.content}] if message.content else []
        parts.extend(_media(part) for part in message.content_parts)
        if message.role == 'assistant' and message.tool_calls:
            keys = [call.get('id') for call in message.tool_calls]
            if not all(keys) or len(set(keys)) != len(keys):
                raise ProviderResponseError('Invalid Gemini tool call IDs')
            calls = [_function_call(call) for call in message.tool_calls]
            # Signatures belong to the original ordered parts, including any
            # non-call parts. Do not move them or forward to another connection.
            state = message.response_items[0] if message.response_items else {}
            if (state.get('type') == 'lg_gemini_parts' and state.get('scope') == scope
                    and state.get('ids') == keys):
                parts = state['parts']
                calls = [part['functionCall'] for part in parts if 'functionCall' in part]
            else:
                parts.extend({'functionCall': call} for call in calls)
            pending.update(zip(keys, calls, strict=True))
        elif message.role == 'assistant' and message.response_items:
            state = message.response_items[0]
            if (state.get('type') == 'lg_gemini_parts' and state.get('scope') == scope
                    and state.get('ids') == [] and state.get('visible') == message.content):
                parts = state['parts']
        if parts:
            contents.append({'role': 'model' if message.role == 'assistant' else 'user', 'parts': parts})
    if pending or not contents:
        raise ProviderResponseError('Incomplete Gemini conversation')
    payload = {'contents': contents}
    if instructions:
        payload['systemInstruction'] = {'parts': instructions}
    return payload


class GeminiProvider(_StreamingHTTPProvider):
    supports_structured_chat = True
    supports_agent_tools = True

    def __init__(self, *, provider_type: str = 'gemini_native', **kwargs: Any) -> None:
        super().__init__(provider_type=provider_type, authorization_scheme='gemini', **kwargs)
        self.base_url = gemini_base_url(self.base_url)

    def _url(self, *, stream: bool) -> str:
        action = 'streamGenerateContent?alt=sse' if stream else 'generateContent'
        return f'{self.base_url}/models/{_model_name(self.model_id)}:{action}'

    def _config(self) -> dict:
        config = {'maxOutputTokens': self.max_output_tokens}
        options = self.call_options
        if options is None:
            return config
        actual = options.actual_reasoning_effort
        thinking = {}
        if options.reasoning_parameter == 'thinking_budget':
            budget = actual if options.thinking_mode != 'off' else 0
            if type(budget) is not int or budget < 0:
                raise ProviderResponseError('Invalid Gemini thinking budget')
            thinking['thinkingBudget'] = min(budget, max(0, self.max_output_tokens - 1))
        elif isinstance(actual, str) and actual.lower() in ('minimal', 'low', 'medium', 'high'):
            thinking['thinkingLevel'] = actual.upper()
        if options.thinking_mode != 'off':
            thinking['includeThoughts'] = True
        if thinking:
            config['thinkingConfig'] = thinking
        return config

    def _reset(self) -> None:
        self.last_usage = {}
        self._counts = {}
        self.last_sources = []
        self.last_request_id = None

    def _candidate(self, data: dict) -> tuple[list[dict], str | None]:
        if 'error' in data:
            error = data['error']
            code = error.get('code') if isinstance(error, dict) else None
            raise ProviderHTTPError('Gemini generation failed', status_code=code if isinstance(code, int) else None)
        if isinstance(data.get('responseId'), str):
            self.last_request_id = data['responseId']
        usage = data.get('usageMetadata')
        if isinstance(usage, dict):
            # Streaming counters are cumulative. Thinking is billed as output
            # but is not included in Gemini's candidatesTokenCount.
            counts = self._counts
            for field in ('promptTokenCount', 'toolUsePromptTokenCount', 'thoughtsTokenCount', 'candidatesTokenCount'):
                value = usage.get(field)
                if type(value) is int and value >= 0:
                    counts[field] = value
            thoughts = counts.get('thoughtsTokenCount', 0)
            self.last_usage.update(input_tokens=counts.get('promptTokenCount', 0) + counts.get('toolUsePromptTokenCount', 0),
                                   reasoning_tokens=thoughts, output_tokens=counts.get('candidatesTokenCount', 0) + thoughts)
            cached = read_cache_count(self.last_usage, usage.get('cachedContentTokenCount'))
            if cached is not None:
                self.last_usage['cached_input_tokens'] = cached
        feedback = data.get('promptFeedback')
        if isinstance(feedback, dict) and feedback.get('blockReason'):
            raise ProviderResponseError('Gemini blocked the prompt')
        candidates = data.get('candidates', [])
        if not isinstance(candidates, list) or (candidates and not isinstance(candidates[0], dict)):
            raise ProviderResponseError('Invalid Gemini candidates')
        candidate = candidates[0] if candidates else {}
        finish = candidate.get('finishReason')
        if finish not in (None, 'STOP', 'MAX_TOKENS'):
            raise ProviderResponseError(f'Gemini generation stopped: {finish}')
        grounding = candidate.get('groundingMetadata')
        if isinstance(grounding, dict):
            for chunk in grounding.get('groundingChunks') or []:
                web = chunk.get('web') if isinstance(chunk, dict) else None
                url = web.get('uri') if isinstance(web, dict) else None
                if isinstance(url, str) and url.startswith(('https://', 'http://')) and not any(
                    item['url'] == url for item in self.last_sources
                ):
                    self.last_sources.append({'url': url, 'title': web.get('title') or url})
        content = candidate.get('content', {})
        parts = content.get('parts', []) if isinstance(content, dict) else None
        if not isinstance(parts, list) or any(not isinstance(part, dict) for part in parts):
            raise ProviderResponseError('Invalid Gemini content parts')
        return parts, finish

    def generate_json(self, prompt: str, schema_name: str, schema: dict) -> dict:
        self._reset()
        payload = {'contents': [{'role': 'user', 'parts': [{'text': prompt}]}],
                   'generationConfig': {**self._config(), 'responseMimeType': 'application/json',
                                        'responseJsonSchema': _schema(schema)}}
        self._check_request_bytes(payload)
        try:
            with self._client() as client:
                response = client.post(self._url(stream=False), json=payload, headers={'Accept': 'application/json'})
                self.last_request_id = response.headers.get('x-request-id')
                parts, finish = self._candidate(_read_json(response))
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError('Gemini generation timed out') from exc
        except httpx.HTTPError as exc:
            self.reset_transport()
            raise ProviderTransportError('Gemini generation transport failed') from exc
        if finish != 'STOP':
            raise ProviderResponseError('Incomplete Gemini structured response')
        text = ''.join(p['text'] for p in parts if not p.get('thought') and isinstance(p.get('text'), str))
        try:
            value = json.loads(text)
        except ValueError as exc:
            raise ProviderResponseError('Gemini structured output is invalid JSON') from exc
        return self._validate_structured_result(value, schema)

    def stream_answer(self, prompt: str) -> Iterable[str]:
        for event in self.stream_chat([ProviderChatMessage(role='user', content=prompt)]):
            if event.type == 'text_delta':
                yield event.content

    def stream_chat(
        self, messages: list[ProviderChatMessage], *, tools: list[dict] | None = None,
    ) -> Iterable[ProviderStreamEvent]:
        self._reset()
        self._validate_media(messages)
        scope = self._continuation_scope()
        payload = _contents(messages, scope)
        payload['generationConfig'] = self._config()
        if tools:
            if not self.supports_agent_tools:
                raise ProviderResponseError('The selected Gemini model does not support tools')
            payload['tools'] = [{'functionDeclarations': _declarations(tools)}]
        if self.call_options and self.call_options.native_web_search:
            if tools:
                # Built-in and custom tools require context circulation on Gemini 3/4.
                if not re.match(r'gemini-(?:[34](?:[.-]|$)|helium)', _model_name(self.model_id)):
                    raise ProviderResponseError('This Gemini model needs external search when using Agent functions')
                payload['toolConfig'] = {'includeServerSideToolInvocations': True}
            payload.setdefault('tools', []).append({'googleSearch': {}})

        parts, calls = [], []
        finish = None
        has_text = False
        try:
            with self._client() as client, self._stream_request(client, self._url(stream=True), payload) as response:
                _check_http(response)
                self.last_request_id = response.headers.get('x-request-id')
                for data in self._sse_payloads(response):
                    batch, reason = self._candidate(data)
                    if finish and batch:
                        raise ProviderResponseError('Unexpected Gemini content after finishReason')
                    finish = reason or finish
                    for part in batch:
                        parts.append(part)
                        if 'functionCall' in part:
                            call = part['functionCall']
                            if not tools or not isinstance(call, dict) or not isinstance(call.get('name'), str) or not call['name']:
                                raise ProviderResponseError('Unexpected Gemini function call')
                            args = call.get('args', {})
                            key = call.get('id') or f'call_{uuid4().hex}'
                            if not isinstance(key, str) or not isinstance(args, dict) or any(c['id'] == key for c in calls):
                                raise ProviderResponseError('Invalid Gemini function arguments or ID')
                            calls.append({'id': key, 'type': 'function', 'function': {
                                'name': call['name'], 'arguments': json.dumps(args, ensure_ascii=False),
                            }})
                        elif isinstance(part.get('text'), str) and part['text']:
                            thought = part.get('thought') is True
                            has_text |= not thought
                            for delta in self._text_deltas(part['text']):
                                if thought:
                                    yield ProviderStreamEvent('reasoning_delta', content=delta, reasoning_kind='summary')
                                else:
                                    yield ProviderStreamEvent('text_delta', content=delta)
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError('Gemini stream timed out') from exc
        except httpx.HTTPError as exc:
            self.reset_transport()
            raise ProviderTransportError('Gemini stream transport failed') from exc

        if not finish:
            self.reset_transport()
            raise ProviderTransportError('Gemini stream ended without finishReason')
        if not has_text and not calls:
            raise ProviderResponseError('Gemini produced no answer')
        state = []
        if calls:
            if finish != 'STOP':
                raise ProviderResponseError('Incomplete Gemini function call')
            state = [{'type': 'lg_gemini_parts', 'scope': scope, 'ids': [c['id'] for c in calls], 'parts': parts}]
            yield ProviderStreamEvent('tool_calls', tool_calls=calls)
        elif any(p.get('thoughtSignature') for p in parts):
            visible = ''.join(p['text'] for p in parts if not p.get('thought') and isinstance(p.get('text'), str))
            state = [{'type': 'lg_gemini_parts', 'scope': scope, 'ids': [], 'visible': visible, 'parts': parts}]
        yield ProviderStreamEvent('completed', finish_reason='tool_calls' if calls else (
            'length' if finish == 'MAX_TOKENS' else 'stop'
        ), response_items=state)
