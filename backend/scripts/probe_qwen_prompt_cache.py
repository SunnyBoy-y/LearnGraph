"""Run a small, billable cache probe against the official Beijing DashScope API."""

import argparse
import json
import os
import sys
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.providers.model_options import ModelCallOptions
from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.openai import ProviderHTTPError, QwenChatProvider


class ProbeProvider(QwenChatProvider):
    raw_usage: dict | None = None

    def _usage_from_chat_chunk(self, usage):
        normalized = super()._usage_from_chat_chunk(usage)
        if normalized is not None:
            self.raw_usage = usage
        return normalized

    def _usage_from_native_dashscope(self, usage):
        self.raw_usage = usage
        super()._usage_from_native_dashscope(usage)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default="qwen-plus")
    parser.add_argument("--protocol", choices=("compatible", "native"), default="compatible")
    args = parser.parse_args()
    api_key = os.environ.get("DASHSCOPE_API_KEY")
    if not api_key:
        parser.error("Set DASHSCOPE_API_KEY in the environment before running this probe.")
    native = args.protocol == "native"
    # Unique to this measurement; no production prompts, user data or tools.
    scope = uuid.uuid4().hex
    prefix = f"Synthetic manual {scope}. Answer with only the requested number.\n" + "\n".join(
        f"Rule {i}: archive paper records after {i % 17 + 1} days and label them as fictional training data."
        for i in range(1, 150)
    )
    for index in range(1, 4):
        provider = ProbeProvider(
            provider_id="cache-probe", model_id=args.model, api_key=api_key,
            base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
            max_output_tokens=64,
            call_options=ModelCallOptions(
                thinking_mode="off", actual_reasoning_effort=None,
                reasoning_parameter="enable_thinking", native_web_search=native,
                search_route="model_native" if native else "disabled",
                provider_options={"enable_thinking": False},
            ),
            capabilities={"chat_search_strategy": "turbo"},
        )
        try:
            for _ in provider.stream_chat([
                ProviderChatMessage("system", prefix),
                ProviderChatMessage("user", f"How many days does rule {index} require?"),
            ]):
                pass
        except ProviderHTTPError as exc:
            print(json.dumps({"call": index, "error": type(exc).__name__, "status": exc.status_code}))
            return 1
        finally:
            if provider._http_client is not None:
                provider._http_client.close()
        usage = provider.last_usage
        cached = usage.get("cached_input_tokens")
        print(json.dumps({
            "protocol": args.protocol, "model": args.model, "call": index,
            "cache_status": "not_reported" if cached is None else "reported_hit" if cached else "reported_zero",
            "usage": usage, "raw_usage": provider.raw_usage,
        }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
