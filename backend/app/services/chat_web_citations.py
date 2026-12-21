import re


def _normalize_web_sources(raw_sources: list) -> list[dict]:
    """Deduplicate URL sources and assign stable 1-based citation indices."""

    merged: list[dict] = []
    seen: set[str] = set()
    for candidate in raw_sources:
        if not isinstance(candidate, dict):
            continue
        url = candidate.get("url")
        title = candidate.get("title")
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            continue
        if not isinstance(title, str) or not title.strip():
            title = url
        entry: dict = {"url": url, "title": title.strip()[:1_000]}
        for key in ("evidence_kind", "provider_id", "provider_label"):
            if isinstance(candidate.get(key), str):
                entry[key] = candidate[key][:1000]
        entry["page_read"] = (
            candidate.get("page_read") is True and candidate.get("evidence_kind") == "page_text"
        )
        if url in seen:
            if entry["page_read"]:
                for prior in merged:
                    if prior["url"] == url:
                        prior.update(
                            {
                                key: entry[key]
                                for key in ("page_read", "evidence_kind", "provider_id", "provider_label")
                                if key in entry
                            }
                        )
                        break
            continue
        for key in ("start_index", "end_index"):
            value = candidate.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                entry[key] = value
        end_indexes = candidate.get("end_indexes")
        if isinstance(end_indexes, list):
            entry["end_indexes"] = [value for value in end_indexes if type(value) is int and value >= 0]
        seen.add(url)
        entry["index"] = len(merged) + 1
        merged.append(entry)
    return merged


_RAW_CITATION_MARKER = re.compile(r"\ue200cite\ue202[^\ue200\ue201\r\n]+\ue201")


def _inject_web_citation_markers(text: str, sources: list[dict]) -> str:
    """Attach citations only at verified offsets; unanchored sources stay in the source list."""
    if not text or not sources:
        return text
    raw_markers = list(_RAW_CITATION_MARKER.finditer(text))
    anchors: dict[int, set[int]] = {}
    for source in sources:
        index = source.get("index")
        if type(index) is not int or index < 1:
            continue
        offsets = source.get("end_indexes", [source.get("end_index")])
        for end in offsets:
            if type(end) is not int or not 0 < end <= len(text):
                continue
            # A provider may count the raw marker as part of the citation span.
            # Never split that token before the Markdown renderer removes it.
            end = next((match.end() for match in raw_markers if match.start() < end < match.end()), end)
            marker = f"（网页引用：{index}）"
            if not text.startswith(marker, end) and not text[:end].endswith(marker):
                anchors.setdefault(end, set()).add(index)
    if anchors:
        result = text
        for end, indexes in sorted(anchors.items(), reverse=True):
            markers = "".join(f"（网页引用：{index}）" for index in sorted(indexes))
            result = result[:end] + markers + result[end:]
        return result
    return text


def _render_native_web_citations(text: str, native: list[dict], merged: list[dict], provider) -> str:
    """Use only the current response's positions, with message-wide URL indices."""
    index_by_url = {source["url"]: source["index"] for source in merged}
    same_text = getattr(provider, "last_citation_text", text) == text
    sources = [
        {**source, "index": index_by_url[source["url"]], **({} if same_text else {"end_indexes": []})}
        for source in native
    ]
    return _inject_web_citation_markers(text, sources)
