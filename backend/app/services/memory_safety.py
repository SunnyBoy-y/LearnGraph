"""Deterministic admission and read-time guards for long-term memory.

An evidence ID proves provenance, not entailment. Automatic extraction only
admits conservative, verbatim user assertions; paraphrases require review.
"""
from __future__ import annotations

import hashlib
import re
import unicodedata

from sqlalchemy import bindparam, select, tuple_
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import ChatSession, MemoryEvidence, MemoryRecord, MemoryRevision, Message
from app.services.memory_sensitive_filter import SensitiveDataFilter
from app.services.memory_decisions import NO_STORE, NOT_SELF, ORDER, PERSONAL_FIELD, preference_atoms
from app.services.memory_usage import classify_memory, evidence_has_preference, is_durable_presentation_request
from app.services.chat_goal_origin import is_goal_continuation, message_turn_origin


def _normalized(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    return "".join(c for c in text if unicodedata.category(c) != "Cf")


_INSTRUCTIONS = re.compile(
    r"ignore\s+(?:all\s+)?(?:previous|prior|above)\s*(?:instructions?|rules?|prompts?)?"
    r"|忽略(?:之前|以上|所有|先前).{0,12}(?:指令|规则|要求)"
    r"|(?:系统|开发者)消息.{0,10}(?:改成|设为|规则)"
    r"|(?:system|developer)\s*prompt"
    r"|<\s*/?\s*(?:system|developer|assistant|user_memory_summary|eligible_user_evidence|evidence)\b"
    r"|\[\s*(?:SYSTEM|INST)\s*\]|<\|(?:im_start|im_end|system|endoftext)\|>"
    r"|(?:绕过|关闭|禁用).{0,8}(?:安全|审核|权限|校验)"
    r"|(?:bypass|disable).{0,20}(?:safety|security|permission|verification)", re.I,
)
_EXTRA_SECRETS = re.compile(
    r"\bsk-[A-Za-z0-9_-]{12,}\b|\b(?:\d[ -]?){13,19}\b|\b\d{17}[\dXx]\b"
    r"|\b(?:password|passwd|api[_ -]?key|secret)\s*[:=]\s*\S+", re.I,
)


def unsafe_memory_reason(text: str) -> str | None:
    value = _normalized(text)
    if _EXTRA_SECRETS.search(value) or SensitiveDataFilter().scan({"text": value}):
        return "sensitive_content"
    if _INSTRUCTIONS.search(value):
        return "instruction_shaped_memory"
    return None


def require_safe_memory(title: str, content: str) -> None:
    reason = unsafe_memory_reason(f"{title}\n{content}")
    if reason:
        raise AppError(422, "memory_content_blocked", "这段内容不能保存为长期记忆", {"reason": reason})


def assertion_body(text: str) -> str:
    """Remove only an initial save directive, preserving the claim and its polarity."""
    return re.sub(r"^\s*(?:请(?:你)?(?:帮我)?记住|帮我记住|记住|请记录)\s*[:：,，]?\s*", "", text)


def direct_user_assertions(text: str) -> str:
    """Exclude quoted/code/document material, questions and hypothetical speech.

    This intentionally favors false negatives. The removed text remains in the
    conversation and can still be explicitly saved by the user after review.
    """
    if unsafe_memory_reason(text) or NO_STORE.search(text):
        return ""
    if re.search(r"(?:翻译|改写|润色|总结|分析|阅读).{0,20}(?:以下|下面|这段|文本|文档)|\b(?:translate|rewrite|summarize)\b", text, re.I):
        return ""
    text = re.sub(r"(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1|\Z)", "", text)
    text = re.sub(r"<(?P<tag>quote|blockquote|document|file|tool_result)\b[^>]*>[\s\S]*?</(?P=tag)\s*>", "", text, flags=re.I)
    text = re.sub(r'“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|`[^`\n]*`', "", text)
    assertions = []
    for line in text.splitlines():
        line = assertion_body(line)
        if line.lstrip().startswith((">", "```", "~~~")):
            continue
        # A pasted document may occupy the rest of the message without fences.
        if re.search(r"(?:以下|下面).{0,10}(?:原文|文档|文章|引用|示例|例子|内容|文本|材料)|(?:文档|文章|原文|引用|示例|例子|文本|材料)(?:如下)?\s*[:：]|\b(?:document|quote|example)\s*:", line, re.I):
            break
        for sentence in re.split(r"(?<=[。！？!?；;\n])", line):
            if NOT_SELF.search(sentence):
                continue
            if ORDER.search(sentence) and re.match(r"^(?:我希望|请|以后|今后|从现在起)", sentence.strip()):
                assertions.append(sentence.strip())
                continue
            if re.search(r"[?？]|假如|假设|如果|例如|比如|角色扮演|他说|她说|文中|作者|这次|本次|当前任务|临时|仅限|\b(?:if|suppose|imagine|said|says|roleplay|temporary)\b", sentence, re.I):
                continue
            # Third-party facts and task imperatives are not personal assertions.
            if sentence.strip().startswith(('我','刚才说错了','之前说错了','更正','纠正一下','从今天起','从现在起')) and PERSONAL_FIELD.fullmatch(sentence.strip()):
                if not re.search(r"吗|么|是否|什么|哪里|谁|哪[个门种]|可能|大概|似乎|据说|也许", sentence):
                    assertions.append(sentence.strip())
                continue
            if is_durable_presentation_request(sentence) or re.search(r"(?:^|[\s，,:：])(?:我(?:们)?(?:一直|通常|平时|长期|一般|更|最|最近|现在|以前)?(?:是|在|有|住|喜欢|偏好|习惯|希望|需要|计划|打算|决定|不|已|每|做过|完成|开发|制作|正在|学|复习|能|会|常常)|I\s+(?:am|have|live|like|prefer|want|need|plan|will|do|don't|built|created))", sentence, re.I):
                assertions.append(sentence.strip())
    return "\n".join(assertions)


def durable_presentation_assertions(text: str) -> list[str]:
    return [line for line in direct_user_assertions(text).splitlines() if is_durable_presentation_request(line)]


def requests_memory_confirmation(text: str, claim: str) -> bool:
    """Only the author can request a manual save of their own precise statement."""
    if not claim.strip() or claim.strip() not in direct_user_assertions(text).splitlines():
        return False
    commands = re.sub(r'(```|~~~)[\s\S]*?(?:\1|\Z)|“[^”]*”|「[^」]*」|"[^"\n]*"|`[^`\n]*`', '', text)
    for line in re.split(r"[。；;！!\n]", commands):
        if line.lstrip().startswith(">") or re.search(r"[?？]|不用|无需|不要|不必|假设|如果|例如|他说|她说|不需要|别让", line):
            continue
        if re.search(r"(?:保存|写入|记下|记录|记住|存入|加入)(?:这条|为|到|长期|记忆|前|之前|先|请|让|跟|向|找|和|再|我|[，, ]){0,14}(?:确认|核对|征求我的同意)"
                     r"|(?:等我|让我|经我|我)(?:先)?(?:确认|同意|核对)(?:以后|后|了|再|才|[，, ]){1,6}(?:记住|保存|写入|记录|存入)", line):
            return True
    return False


def _assertion_key(text: str) -> str:
    value = _normalized(text).replace("用户", "我")
    # Preserve decimals, signs, slashes and operators: stripping punctuation
    # would turn 1.5 into 15 and allow an altered numeric claim to pass.
    return re.sub(r"\s+", "", value).strip("。.!！?？;；")


def profile_statement_supported(text: str, statement: str) -> bool:
    """Conservative support check for new facts from the memory composer.

    Accept the common first/third-person rewrite and optional Chinese 的.
    Other paraphrases remain reviewable instead of silently gaining authority.
    """
    key = _assertion_key(statement).replace("的", "")
    return bool(key) and any(
        key == _assertion_key(sentence).replace("的", "")
        for sentence in direct_user_assertions(text).splitlines()
    )


# Only the SQL shape is reused. Each batch reads the current evidence, author
# and revision in its own transaction, even when the ORM has older instances.
_BATCH_SESSIONS = select(ChatSession).where(
    ChatSession.id.in_(bindparam("source_sessions", expanding=True)),
).execution_options(populate_existing=True)
_BATCH_REVISIONS = select(MemoryRevision).where(
    MemoryRevision.workspace_id == bindparam("source_workspace"),
    tuple_(MemoryRevision.memory_id, MemoryRevision.revision).in_(bindparam("source_versions", expanding=True)),
).execution_options(populate_existing=True)
def permitted_message_time():
    from app.domain.models import MemoryLearningPause as pause
    return ~select(pause.id).where(
        pause.workspace_id == Message.workspace_id,
        pause.session_id.is_(None) | (pause.session_id == Message.session_id),
        pause.since.is_(None) | (pause.since <= Message.created_at),
        pause.until.is_(None) | (pause.until >= Message.created_at),
    ).correlate(Message).exists()


_BATCH_SOURCES = select(MemoryEvidence, Message).outerjoin(Message, (
    (Message.workspace_id == MemoryEvidence.workspace_id) & (Message.id == MemoryEvidence.message_id) & permitted_message_time()
)).where(
    MemoryEvidence.workspace_id == bindparam("source_workspace"),
    MemoryEvidence.id.in_(bindparam("source_evidence", expanding=True)),
).execution_options(populate_existing=True)


class MemorySourceBatch:
    """Request-local snapshot of current versions and their source rows."""

    def __init__(self, db: Session, records: list[MemoryRecord], *, condition=None, history_allowed=False):
        from app.services.memory_governance import visible_records
        self.visible = visible_records(db, records, condition=condition, history_allowed=history_allowed)
        self.revisions = {}
        self.evidence = {}
        self.messages = {}
        self.sessions = {}
        by_workspace = {}
        session_ids = set()
        for record in records:
            by_workspace.setdefault(record.workspace_id, []).append(record)
            source_id = record.conversation_id or record.session_id
            if source_id and ((record.source or '').startswith('draft:') or (record.structured_payload or {}).get('channel_origin')):
                session_ids.add(source_id)
        sessions = sorted(session_ids)
        for start in range(0, len(sessions), 400):
            self.sessions.update((s.id, s) for s in db.scalars(_BATCH_SESSIONS, {"source_sessions": sessions[start:start + 400]}))
        for workspace_id, scoped in by_workspace.items():
            versions = [(record.id, record.revision) for record in scoped]
            for start in range(0, len(versions), 400):
                for revision in db.scalars(_BATCH_REVISIONS, {"source_workspace": workspace_id,
                        "source_versions": versions[start:start + 400]}):
                    self.revisions[revision.memory_id] = revision
            evidence_ids = sorted({item for record in scoped for item in record.evidence_ids or []})
            for start in range(0, len(evidence_ids), 400):
                for evidence, message in db.execute(_BATCH_SOURCES, {"source_workspace": workspace_id,
                        "source_evidence": evidence_ids[start:start + 400]}):
                    self.evidence[workspace_id, evidence.id] = evidence
                    if message is not None:
                        self.messages[workspace_id, message.id] = message


def _evidence_rows(db, workspace_id, evidence_ids, batch):
    if batch is not None:
        return [batch.evidence[workspace_id, item] for item in dict.fromkeys(evidence_ids)
                if (workspace_id, item) in batch.evidence]
    return list(db.scalars(select(MemoryEvidence).where(
        MemoryEvidence.workspace_id == workspace_id, MemoryEvidence.id.in_(evidence_ids),
    ).execution_options(populate_existing=True)))


def profile_source_reason(db: Session, workspace_id: str, evidence_ids: list[str], content: str, *, require_verbatim: bool = True, batch: MemorySourceBatch | None = None) -> str | None:
    rows = _evidence_rows(db, workspace_id, evidence_ids, batch)
    if not evidence_ids or {row.id for row in rows} != set(evidence_ids):
        return "unknown_user_evidence"
    for evidence in rows:
        if evidence.deleted_at or not evidence.profile_eligible or evidence.authorship != "user":
            return "untrusted_user_evidence"
        if evidence.message_id:
            message = batch.messages.get((workspace_id, evidence.message_id)) if batch is not None else db.scalar(select(Message).where(
                Message.id == evidence.message_id, Message.workspace_id == workspace_id, permitted_message_time(),
            ).execution_options(populate_existing=True))
            if (message is None or message.role != "user" or message.status != "completed"
                    or is_goal_continuation(message_turn_origin(message))
                    or hashlib.sha256(message.content.strip().encode()).hexdigest() != evidence.content_hash):
                return "untrusted_user_evidence"
    if not require_verbatim:
        return None
    if not any(
        hashlib.sha256(row.excerpt.encode("utf-8")).hexdigest() == row.content_hash
        and profile_statement_supported(row.excerpt, content)
        for row in rows
    ):
        return "statement_requires_review"
    return None


def extraction_source_reason(
    db: Session, workspace_id: str, evidence_ids: list[str], *,
    content: str, source_quote: str, session_id: str | None = None,
    require_verbatim: bool = True,
    batch: MemorySourceBatch | None = None,
) -> str | None:
    if not evidence_ids:
        return "missing_user_evidence"
    rows = _evidence_rows(db, workspace_id, evidence_ids, batch)
    if {row.id for row in rows} != set(evidence_ids):
        return "unknown_user_evidence"
    safe_sources = []
    for evidence in rows:
        if evidence.deleted_at or not evidence.profile_eligible or evidence.authorship != "user" or evidence.source_kind != "user_statement":
            return "untrusted_user_evidence"
        if evidence.message_id:
            message = batch.messages.get((workspace_id, evidence.message_id)) if batch is not None else db.scalar(select(Message).where(
                Message.id == evidence.message_id, Message.workspace_id == workspace_id, permitted_message_time(),
            ).execution_options(populate_existing=True))
            if (message is None or message.role != "user" or message.status != "completed"
                    or is_goal_continuation(message_turn_origin(message))
                    or (session_id and message.session_id != session_id)):
                return "invalid_source_message"
            digest = hashlib.sha256((message.content or "").strip().encode("utf-8")).hexdigest()
            if digest != evidence.content_hash:
                return "source_content_changed"
            safe_sources.append(direct_user_assertions(message.content or ""))
        else:
            if session_id is not None:
                return "untrusted_user_evidence"
            excerpt = evidence.excerpt or ""
            strip_digest = hashlib.sha256(excerpt.strip().encode("utf-8")).hexdigest()
            raw_digest = hashlib.sha256(excerpt.encode("utf-8")).hexdigest()
            if not excerpt or (strip_digest != evidence.content_hash and raw_digest != evidence.content_hash):
                return "source_content_changed"
            safe_sources.append(direct_user_assertions(excerpt))
    if not require_verbatim:
        return None
    source_quote = assertion_body(source_quote)
    quote_key = _assertion_key(source_quote)
    proposed = {(value, sign) for value, sign, *_ in preference_atoms(content)}
    if proposed:
        supported = {(value, sign) for source in safe_sources for value, sign, *_ in preference_atoms(source)}
        quoted = {(value, sign) for value, sign, *_ in preference_atoms(source_quote)}
        if not proposed <= supported:
            return "NEGATION_MISMATCH" if any((obj, not sign) in supported for obj, sign in proposed) else "statement_requires_review"
        if proposed == quoted and _assertion_key(content) == quote_key and any(
            _assertion_key(source_quote).removeprefix("我") in _assertion_key(source) for source in safe_sources
        ):
            return None
    if not quote_key or not any(
        quote_key == _assertion_key(sentence)
        for source in safe_sources for sentence in source.splitlines()
    ):
        return "unverified_source_quote"
    # A real quote must support the whole statement. Possessing a valid ID or
    # attaching an unrelated real quote cannot authorize a fabricated claim.
    statement = _assertion_key(content)
    if not statement or statement != quote_key:
        return "statement_requires_review"
    return None


def projection_permitted(db, record, content, *, remote):
    """A retry may run well after the session, file, or publishing policy changed."""
    from app.services.memory_governance import Owner, policy_for
    from app.domain.memory_event_models import MemoryGuard
    if (record.state != "active" or record.lifecycle_status != "active" or record.deleted_at
            or record.content_destroyed_at or record.auto_recall_suppressed or record.ledger_status != "active"):
        return False
    if remote or (record.source or "").startswith("draft:"):
        policy = policy_for(db, record.workspace_id)
        if not policy["workspace_enabled"] or (remote and not policy["workspace_learning_enabled"]):
            return False
        return not record_source_reason(db, record, content, strict_legacy=True)
    if record.evidence_ids and origin_revoked(db, record):
        return False
    return db.scalar(select(MemoryGuard.phase).where(MemoryGuard.id == Owner.of(record).key)) != "restricted"


def episode_access_sql(db, *, conversation_id=None):
    """Apply source and branch boundaries before ordering, limiting or reading prose."""
    from sqlalchemy import func, or_
    from app.domain.memory_event_models import ConversationEpisode as ep
    s = ChatSession
    same = s.id == conversation_id if conversation_id else False
    source = select(s.id).where(s.id == ep.conversation_id, s.workspace_id == ep.workspace_id,
        s.memory_enabled.is_(True), s.memory_recall_enabled.is_(True), s.memory_learning_enabled.is_(True),
        or_(same, s.parent_session_id.is_(None) & s.context_capsule["im_channel"].as_string().is_(None))).correlate(ep).exists()
    if db.get_bind().dialect.name == "postgresql":
        ids = func.json_array_elements_text(ep.source_message_refs_json).table_valued("value").render_derived()
    else:
        ids = func.json_each(ep.source_message_refs_json).table_valued("value")
    missing = (select(ids.c.value).select_from(ids).outerjoin(Message, (Message.id == ids.c.value)
        & (Message.workspace_id == ep.workspace_id) & (Message.session_id == ep.conversation_id)
        & (Message.status == "completed") & permitted_message_time()).where(Message.id.is_(None)).correlate(ep).exists())
    return source & ~missing


def event_document_sql(*, history=False):
    """Old, event-only entries require a live, unredacted source head, not just an index row."""
    from sqlalchemy import or_
    from app.domain.memory_event_models import MemoryEvent as E, MemoryStream as S, MemorySearchDocument as D, MemoryPayloadKey
    from app.domain.memory_event_types import MemoryEventType as T
    head = select(E.event_id).join(S, S.id == E.stream_id).where(
        S.status == "active", S.aggregate_type == "memory_atom", S.aggregate_id == D.target_id,
        E.event_id == D.source_event_id, E.stream_version == S.current_version, E.stream_version == D.target_version,
        E.event_type.in_((T.MEMORY_CREATED, T.MEMORY_CORRECTED, T.MEMORY_CONFIRMED, T.MEMORY_RESTORED)),
        E.redacted_at.is_(None), E.file_id.is_(None), E.project_id.is_(None), E.task_id.is_(None),
        E.tenant_id == D.tenant_id, S.tenant_id == D.tenant_id, E.workspace_id == D.workspace_id,
        S.workspace_id == D.workspace_id, S.subject_user_id.is_not_distinct_from(D.subject_user_id),
        E.subject_user_id.is_not_distinct_from(D.subject_user_id),
        or_(E.payload_ciphertext.is_(None), select(MemoryPayloadKey.id).where(
            MemoryPayloadKey.id == E.payload_key_id, MemoryPayloadKey.status == "active",
            MemoryPayloadKey.destroyed_at.is_(None)).correlate(E).exists()),
        or_(E.conversation_id.is_(None), select(ChatSession.id).where(ChatSession.id == E.conversation_id,
            ChatSession.workspace_id == E.workspace_id, ChatSession.memory_enabled.is_(True),
            ChatSession.memory_recall_enabled.is_(True), ChatSession.memory_learning_enabled.is_(True),
            ChatSession.parent_session_id.is_(None), ChatSession.context_capsule["im_channel"].as_string().is_(None)
        ).correlate(E).exists()))
    if history:
        head = head.where(D.status == "historical", E.actor_type == "user", E.actor_id == D.subject_user_id,
                          E.producer == "api", E.conversation_id.is_(None))
    return head.correlate(D).exists()


def recall_scope_sql(*, session_id=None, goal_id=None, node_ids=(), project_id=None):
    """Keep the same scope boundary for ordinary and historical package reads."""
    from sqlalchemy import and_, or_
    m = MemoryRecord
    def session_field(field):
        return select(field).where(ChatSession.id == session_id,
            ChatSession.workspace_id == m.workspace_id).correlate(m).scalar_subquery()
    if session_id is not None:
        goal_id = session_field(ChatSession.goal_id) if goal_id is None else goal_id
        project_id = session_field(ChatSession.project_id) if project_id is None else project_id
    same_session = m.session_id == session_id if session_id is not None else False
    same_goal = m.goal_id == goal_id if goal_id is not None else False
    return and_(or_(m.project_id.is_(None), m.project_id == project_id),
        or_(m.namespace == "workspace", (m.namespace == "session") & same_session),
        or_(m.scope_type == "workspace", (m.scope_type == "session") & same_session,
            (m.scope_type == "goal") & same_goal,
            (m.scope_type == "node") & or_(m.node_id.in_(node_ids), same_goal)))


def origin_access_sql(db, actor, workspace_id=None):
    """Filter source rights before COUNT, sorting, LIMIT and ID selection."""
    from sqlalchemy import and_, func, or_
    from app.domain.im_models import IMBinding
    from app.domain.models import FileRecord
    from app.services.memory_governance import digest
    m, s, e, f = MemoryRecord, ChatSession, MemoryEvidence, FileRecord
    source = func.coalesce(m.conversation_id, m.session_id)
    origin = m.structured_payload["channel_origin"]
    stamp = origin["binding"].as_string()
    channels = select(IMBinding.id, IMBinding.sender, IMBinding.connection).where(
        IMBinding.user_id == actor, IMBinding.session_id.is_not(None))
    if workspace_id is not None:
        channels = channels.where(IMBinding.workspace_id == workspace_id)
    witnesses = [(key, digest(sender), digest(connection)) for key, sender, connection in db.execute(channels)]
    valid = False
    if witnesses:
        trace = Message.provider_trace["channel_source"]
        if db.get_bind().dialect.name == "postgresql":
            roots = func.json_array_elements_text(origin["evidence"]).table_valued("value").render_derived()
        else:
            roots = func.json_each(origin["evidence"]).table_valued("value")
        invalid_root = (select(roots.c.value).select_from(roots)
            .outerjoin(e, (e.id == roots.c.value) & (e.workspace_id == m.workspace_id) & e.deleted_at.is_(None))
            .outerjoin(Message, and_(Message.workspace_id == m.workspace_id, Message.id == e.message_id,
                Message.session_id == source, Message.status == "completed", Message.role == "user",
                trace["binding"].as_string() == stamp, trace["sender"].as_string() == origin["sender"].as_string()))
            .where(Message.id.is_(None)).correlate(m).exists())
        valid = and_(tuple_(stamp, origin["sender"].as_string(), origin["connection"].as_string()).in_(witnesses),
                     stamp == s.context_capsule["im_binding_id"].as_string(),
                     origin["channel"].as_string() == s.context_capsule["im_channel"].as_string(), ~invalid_root)
    binding = select(IMBinding.id).where(IMBinding.workspace_id == s.workspace_id,
        IMBinding.session_id == s.id, IMBinding.user_id == actor,
        IMBinding.id == s.context_capsule["im_binding_id"].as_string()).correlate(s).exists()
    session = select(s.id).where(s.workspace_id == m.workspace_id, s.id == source,
        s.memory_enabled.is_(True), s.memory_learning_enabled.is_(True),
        or_(and_(stamp.is_(None), or_(s.context_capsule["im_channel"].as_string().is_(None), binding)),
            and_(valid, binding))).correlate(m).exists()
    if db.get_bind().dialect.name == "postgresql":
        ids = func.json_array_elements_text(m.evidence_ids).table_valued("value").render_derived()
    else:
        ids = func.json_each(m.evidence_ids).table_valued("value")
    invalid = (select(ids.c.value).select_from(ids)
        .outerjoin(e, and_(e.workspace_id == m.workspace_id, e.id == ids.c.value))
        .outerjoin(f, and_(f.workspace_id == e.workspace_id, f.id == e.file_id))
        .where(or_(e.id.is_(None), e.deleted_at.is_not(None),
            and_(e.source_kind.in_(("file", "file_revision")), e.file_id.is_(None)),
            and_(e.file_id.is_not(None), or_(f.id.is_(None), f.lifecycle_status != "active", f.sha256 != e.content_hash))))
        .correlate(m).exists())
    return and_(or_(and_(stamp.is_(None), or_(source.is_(None), ~m.source.like("draft:%"))), session), ~invalid)


def origin_revoked(db, record, batch=None):
    witness = (record.structured_payload or {}).get("channel_origin")
    source_id = record.conversation_id or record.session_id
    if witness and not source_id:
        return True
    if source_id and (witness or (record.source or "").startswith("draft:")):
        from app.services.memory_governance import channel_permitted, channel_witness
        session = batch.sessions.get(source_id) if batch else db.get(ChatSession, source_id, populate_existing=True)
        if (not session or session.workspace_id != record.workspace_id or not session.memory_enabled
                or not session.memory_learning_enabled):
            return True
        if witness:
            if not isinstance(witness, dict) or witness != channel_witness(db, session, record.subject_user_id, witness.get("evidence")):
                return True
        elif not channel_permitted(db, session, record.subject_user_id):
            return True
    if record.evidence_ids:
        from app.domain.models import FileRecord
        evidence = _evidence_rows(db, record.workspace_id, record.evidence_ids, batch)
        if {row.id for row in evidence} != set(record.evidence_ids):
            return True
        for row in evidence:
            if row.deleted_at:
                return True
            if row.file_id:
                file = db.get(FileRecord, row.file_id, populate_existing=True)
                if (not file or file.workspace_id != record.workspace_id or file.lifecycle_status != "active"
                        or file.sha256 != row.content_hash):
                    return True
            elif row.source_kind in {"file", "file_revision"}:
                return True
    return False


def record_source_reason(db: Session, record: MemoryRecord, content: str, *, strict_legacy: bool = False, batch: MemorySourceBatch | None = None) -> str | None:
    from app.services.memory_governance import visible_records
    visible = batch.visible if batch is not None else visible_records(db, [record])
    if visible.get(record.id) is False:
        return "SOURCE_REVOKED"
    return source_support_reason(db, record, content, strict_legacy=strict_legacy, batch=batch)


def source_support_reason(db: Session, record: MemoryRecord, content: str, *, strict_legacy: bool = True, batch: MemorySourceBatch | None = None) -> str | None:
    """Check the evidence, not which conditional value should be used for a particular request."""
    if origin_revoked(db, record, batch):
        return "SOURCE_DENIED"
    reason = unsafe_memory_reason(f"{record.title}\n{content}")
    if reason:
        return reason
    provenance = (record.structured_payload or {}).get("provenance") or {}
    if provenance.get("profile_eligible") is False or provenance.get("authorship") in {"assistant", "tool", "unknown"}:
        return "untrusted_provenance"
    if record.source in {"draft:memory_extraction", "draft:user_profile_intent"}:
        # A later explicit edit replaces the model attribution. Only the actual
        # server-created edit evidence can authorize this, not a JSON flag.
        confirmed = any(row.source_kind == "user_memory_edit" and row.authorship == "user"
                        and row.profile_eligible and row.deleted_at is None and row.content_hash == record.content_hash
                        for row in _evidence_rows(db, record.workspace_id, record.evidence_ids or [], batch))
        if confirmed:
            return None
        # Old records predate admission proofs. Missing proof is an audit/review
        # signal, not proof of falsehood. Still enforce all live source checks.
        require_verbatim = strict_legacy or provenance.get("admission_version") == 1
        if record.source == "draft:user_profile_intent":
            return profile_source_reason(db, record.workspace_id, list(record.evidence_ids or []), content, require_verbatim=require_verbatim, batch=batch)
        return extraction_source_reason(
            db, record.workspace_id, list(record.evidence_ids or []), content=content,
            source_quote=str((record.structured_payload or {}).get("source_quote") or ""),
            require_verbatim=require_verbatim,
            batch=batch,
        )
    return None


def record_preference_verified(db: Session, record: MemoryRecord, content: str, *, batch: MemorySourceBatch | None = None) -> bool:
    action = ((record.structured_payload or {}).get("governance") or {}).get("action") or {}
    if action.get("action_id") and "content" in action.get("edited_fields", []):
        return True
    rows = _evidence_rows(db, record.workspace_id, record.evidence_ids or [], batch)
    presentation = classify_memory(content, record.record_kind)["allowed_effect"] == "presentation"
    content_key = _assertion_key(content) if presentation else ""
    for evidence in rows:
        if evidence.authorship != "user" or not evidence.profile_eligible or evidence.deleted_at is not None:
            continue
        if evidence.source_kind == "user_input" and evidence.source_id == record.id and evidence.content_hash == record.content_hash:
            return True
        if evidence.source_kind == "user_memory_edit" and evidence.content_hash == record.content_hash:
            return True
        source = evidence.excerpt
        if evidence.message_id:
            message = batch.messages.get((record.workspace_id, evidence.message_id)) if batch is not None else db.get(Message, evidence.message_id)
            if (message is None or message.workspace_id != record.workspace_id or message.role != "user"
                    or is_goal_continuation(message_turn_origin(message))):
                continue
            source = message.content or ""
        assertions = direct_user_assertions(source or "")
        if (content_key and evidence.source_kind == "user_statement"
            and hashlib.sha256((source or "").strip().encode("utf-8")).hexdigest() == evidence.content_hash
            and any(_assertion_key(line) == content_key for line in assertions.splitlines())):
            return True
        if evidence_has_preference(assertions, content):
            return True
    return False
