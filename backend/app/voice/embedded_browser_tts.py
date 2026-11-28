"""Browser TTS: stream speech commands over RTVI, never replay them from the journal."""

import asyncio
from collections import deque
from dataclasses import dataclass
import re

from pipecat.frames.frames import (
    AggregatedTextFrame, BotStartedSpeakingFrame, BotStoppedSpeakingFrame,
    CancelFrame, EndFrame, Frame, InterruptionFrame, LLMFullResponseEndFrame,
    LLMFullResponseStartFrame, TextFrame, TTSSpeakFrame,
    TranscriptionFrame, InterimTranscriptionFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.processors.frameworks.rtvi.frames import RTVIServerMessageFrame

from app.voice.embedded_tts_aggregator import CommaSentenceAggregator
from app.voice.response_guard import SpeechContentGuard

BROWSER_TTS_MESSAGE = "learngraph-browser-tts"
BROWSER_TTS_RECEIPT = "learngraph-browser-tts-receipt"


@dataclass
class _Sentence:
    seq: int
    text: str
    started: bool = False


class BrowserTTSService(FrameProcessor):
    """Pipecat output adapter for an ordered, browser-owned media queue.

    Receipts are scoped to issued sentences on this peer. The server still owns
    the turn lifecycle; synthesized-but-unplayed text never reaches the journal.
    """

    def __init__(self, *, journal, generation_source):
        super().__init__()
        self._journal = journal
        self._generation_source = generation_source
        self._aggregator = CommaSentenceAggregator()
        self._lock = asyncio.Lock()
        self._sentences: deque[_Sentence] = deque()
        self._turn_id = None
        self._generation = -1
        self._context = 0
        self._cursor_ms = 0
        self._finished_text = False
        self._speaking = False
        self.on_playback_ended = None
        self.content_guard = SpeechContentGuard()
        self.conversation_policy = None

    async def _send(self, action: str, **payload):
        await self.push_frame(RTVIServerMessageFrame(data={
            "type": BROWSER_TTS_MESSAGE,
            "action": action,
            "generation_id": self._generation,
            "turn_id": self._turn_id,
            **payload,
        }))

    async def _bot_speaking(self, speaking: bool):
        if speaking == self._speaking:
            return
        self._speaking = speaking
        frame = BotStartedSpeakingFrame() if speaking else BotStoppedSpeakingFrame()
        frame.metadata["browser_tts"] = True
        await self.push_frame(frame, FrameDirection.UPSTREAM)

    async def _cancel(self):
        if self._turn_id is None:
            return
        self._sentences.clear()
        self._finished_text = False
        await self._send("cancel")
        self._turn_id = None
        await self._bot_speaking(False)

    async def _finish_if_drained(self):
        if self._sentences or not self._finished_text or self._turn_id != self._journal.current_turn_id():
            return
        self._finished_text = False
        if self._journal.foreground_busy():
            await self._journal.playback_ended(turn_final=False)
            return
        self._turn_id = None
        if self.on_playback_ended is not None:
            await self.on_playback_ended(interrupted=False)
        await self._journal.playback_ended()

    async def _fail(self):
        turn_id = self._turn_id
        await self._cancel()
        if self.on_playback_ended is not None:
            await self.on_playback_ended(interrupted=True)
        await self._journal.notice("tts", "browser_tts_unavailable", "浏览器语音未能完成播报。可试听检查，或切换语音引擎后重连。")
        await self._journal.tts_failed(turn_id)

    async def _submit(self, text: str):
        if not re.search(r"\w", text) or self._journal is None:
            return
        turn_id = self._journal.current_turn_id()
        if turn_id is None:
            return
        policy = self.conversation_policy
        plan = getattr(policy, "plan", None)
        if not self.content_guard.admit(
            text, (self._context, getattr(policy, "revision", 0)),
            no_repeat=bool(getattr(policy, "no_repeat", False)),
            allow_repeat=bool(plan and (plan.allow_repeat or re.search(r"两遍|三遍|两次|三次|台词|逐句", plan.request_text))),
        ):
            return
        generation = self._generation_source()
        if turn_id != self._turn_id or generation != self._generation:
            await self._cancel()
            self._turn_id = turn_id
            self._generation = generation
            self._cursor_ms = 0
        # Bound both the client queue and the amount of text in a single job.
        for part in self._chunk_text(text):
            if len(self._sentences) >= 128:
                await self._fail()
                return
            seq = self._journal.reserve_sentence_seq()
            if seq is None:
                return
            self._journal.tts_submitted()
            self._sentences.append(_Sentence(seq, part))
            await self._send("speak", sentence_seq=seq, text=part)

    @staticmethod
    def _chunk_text(text: str, limit: int = 180) -> list[str]:
        remaining = text.strip()
        chunks: list[str] = []
        while len(remaining) > limit:
            window = remaining[:limit + 1]
            cut = max(
                window.rfind("。"), window.rfind("！"), window.rfind("？"),
                window.rfind("；"), window.rfind("，"), window.rfind("、"),
                window.rfind(";"), window.rfind(","), window.rfind(" "),
            )
            if cut < limit // 2:
                cut = limit
            else:
                cut += 1
            part = remaining[:cut].strip()
            if part:
                chunks.append(part)
            remaining = remaining[cut:].strip()
        if remaining:
            chunks.append(remaining)
        return chunks

    async def receipt(self, data: dict):
        async with self._lock:
            await self._apply_receipt(data)

    async def _apply_receipt(self, data: dict):
        if (not self._sentences or self._turn_id != data.get("turn_id")
                or self._generation != data.get("generation_id")
                or self._generation != self._generation_source()
                or self._turn_id != self._journal.current_turn_id()):
            return
        current = self._sentences[0]
        if type(data.get("sentence_seq")) is not int or data["sentence_seq"] != current.seq:
            return
        phase = data.get("phase")
        if phase == "started" and not current.started:
            current.started = True
            await self._journal.sentence_queued(current.text, sequence=current.seq,
                audio_cursor_ms=self._cursor_ms, generation_id=self._generation)
            if not self._speaking:
                await self._journal.playback_started()
                await self._bot_speaking(True)
        elif phase == "ended" and current.started:
            duration = data.get("duration_ms")
            self._cursor_ms += min(120_000, max(1, duration)) if type(duration) is int else 1
            self._sentences.popleft()
            await self._journal.sentence_ended(sentence_seq=current.seq,
                audio_end_cursor_ms=self._cursor_ms, generation_id=self._generation)
            if not self._sentences:
                await self._bot_speaking(False)
                if not self._finished_text:
                    await self._journal.playback_ended(turn_final=False)
            await self._finish_if_drained()
        elif phase == "failed":
            await self._fail()

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        async with self._lock:
            await self._process(frame, direction)

    async def _process(self, frame: Frame, direction: FrameDirection):
        if isinstance(frame, (InterruptionFrame, CancelFrame, EndFrame)):
            await self._aggregator.handle_interruption()
            await self._cancel()
        elif direction == FrameDirection.DOWNSTREAM:
            if isinstance(frame, LLMFullResponseStartFrame):
                self._context += 1
                self._finished_text = False
                await self._aggregator.reset()
            elif isinstance(frame, (LLMFullResponseEndFrame, TTSSpeakFrame)) and not getattr(frame, "skip_tts", False):
                if isinstance(frame, TTSSpeakFrame):
                    await self._submit(frame.text)
                else:
                    tail = await self._aggregator.flush()
                    if tail:
                        await self._submit(tail.text)
                self._finished_text = True
                if self._turn_id is not None:
                    await self._finish_if_drained()
            elif isinstance(frame, TextFrame) and not isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)):
                if not frame.skip_tts:
                    if isinstance(frame, AggregatedTextFrame):
                        await self._submit(frame.text)
                    else:
                        async for sentence in self._aggregator.aggregate(frame.text):
                            await self._submit(sentence.text)
                # Only playback receipts may add assistant speech to context.
                return
        await self.push_frame(frame, direction)
