"""Route explicit provider-emitted markup before rich text interpretation."""
from app.providers.ports.model import ProviderStreamEvent


class TaggedOutput:
    def __init__(self):
        self.tail = ''
        self.close = []
        self.code = ''
        self.escape = False

    def feed(self, text, *, end=False):
        text = self.tail + text
        self.tail = ''
        start = i = 0
        while i < len(text):
            char = text[i]
            if self.escape:
                self.escape = False
            elif char == '\\' and not self.code and not self.close:
                self.escape = True
            elif char in '`~' and not self.close:
                j = i + 1
                while j < len(text) and text[j] == char:
                    j += 1
                if j == len(text) and not end and j - i < 64:
                    break
                run = text[i:j]
                if not self.code and (char == '`' or len(run) >= 3):
                    self.code = run
                elif run == self.code or (len(self.code) >= 3 and run.startswith(self.code)):
                    self.code = ''
                i = j
                continue
            elif char == '<' and not self.code:
                tags = ('<think>', '<thinking>', *self.close[-1:])
                prefix = text[i:i+11].lower()
                if not end and any(tag.startswith(prefix) and tag != prefix for tag in tags):
                    break
                tag = next((t for t in tags if prefix.startswith(t)), None)
                if tag:
                    if i > start:
                        yield self.event(text[start:i])
                    if tag.startswith('</'):
                        self.close.pop()
                    else:
                        self.close.append('</' + tag[1:])
                    start = i = i + len(tag)
                    continue
            i += 1
        if i > start:
            yield self.event(text[start:i])
        self.tail = text[i:]

    def event(self, chunk):
        return ProviderStreamEvent('reasoning_delta' if self.close else 'text_delta', content=chunk)


def route_tagged_output(events):
    parser = TaggedOutput()
    for event in events:
        if event.type == 'text_delta' and event.content:
            # Raw markup is not a provider-approved public summary.
            yield from (item for item in parser.feed(event.content) if item.type == 'text_delta')
        else:
            if event.type in {'tool_calls', 'completed'}:
                yield from (item for item in parser.feed('', end=True) if item.type == 'text_delta')
                parser = TaggedOutput()
            yield event
    yield from (item for item in parser.feed('', end=True) if item.type == 'text_delta')


def answer_text(text):
    """Project legacy assistant prose only. Never mutate stored history or user input."""
    if not text or '<' not in text:
        return text
    return ''.join(e.content for e in TaggedOutput().feed(text, end=True) if e.type == 'text_delta')


def answer_projection(parts, fallback, *, completed_only=False):
    """Never promote a planning part to an answer, even on an interrupted round."""
    texts = [p for p in parts if p.part_type == 'text']
    if not texts:
        return answer_text(fallback)
    return answer_text(''.join(
        p.content or '' for p in texts
        if (p.data or {}).get('kind') not in {'plan_narration', 'progress', 'commentary'}
        and (not completed_only or p.status == 'completed')
    ))
