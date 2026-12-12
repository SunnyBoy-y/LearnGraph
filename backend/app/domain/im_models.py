"""Server-side identities and durable delivery records for private IM channels."""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, false
from sqlalchemy.orm import Mapped, mapped_column

from app.domain.models import Base, LenientJSON, TimestampMixin, WorkspaceScopedMixin, new_id


class IMChannelConfig(Base, TimestampMixin, WorkspaceScopedMixin):
    __tablename__ = "im_channel_configs"
    __table_args__ = (
        UniqueConstraint("provider", "user_id", name="uq_im_channel_config_user"),
        UniqueConstraint("provider", "app_id", name="uq_im_channel_config_app_id"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    provider: Mapped[str] = mapped_column(String(32))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    app_id: Mapped[str] = mapped_column(String(64))
    secret_ciphertext: Mapped[str] = mapped_column(Text)
    secret_algorithm: Mapped[str] = mapped_column(String(64))
    secret_key_provider: Mapped[str] = mapped_column(String(64))
    secret_key_version: Mapped[int] = mapped_column(Integer)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)


class IMChannelState(Base, TimestampMixin):
    __tablename__ = "im_channel_states"
    config_id: Mapped[str] = mapped_column(
        ForeignKey("im_channel_configs.id", ondelete="CASCADE"),
        primary_key=True,
    )
    sync_buf: Mapped[str] = mapped_column(Text, default="")
    context_token: Mapped[str] = mapped_column(Text, default="")
    session_expired: Mapped[bool] = mapped_column(Boolean, default=False)
    last_error: Mapped[str | None] = mapped_column(Text, default=None)


class IMBindingCode(Base, WorkspaceScopedMixin):
    __tablename__ = "im_binding_codes"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    connection: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class IMBinding(Base, TimestampMixin, WorkspaceScopedMixin):
    __tablename__ = "im_bindings"
    __table_args__ = (
        UniqueConstraint("connection", "sender", name="uq_im_binding_sender"),
        UniqueConstraint("connection", "user_id", name="uq_im_binding_user"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    connection: Mapped[str] = mapped_column(String(64))
    sender: Mapped[str] = mapped_column(String(192))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    session_id: Mapped[str | None] = mapped_column(ForeignKey("chat_sessions.id", ondelete="SET NULL"), index=True)
    preferred_provider_id: Mapped[str | None] = mapped_column(String(36), default=None)
    preferred_model_id: Mapped[str | None] = mapped_column(String(160), default=None)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)


class IMInbound(Base, TimestampMixin, WorkspaceScopedMixin):
    __tablename__ = "im_inbound"
    __table_args__ = (UniqueConstraint("connection", "message_id", name="uq_im_inbound_message"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    connection: Mapped[str] = mapped_column(String(64))
    message_id: Mapped[str] = mapped_column(String(128))
    # Immutable generation of the binding. Unbind/rebind never resumes old work.
    binding_id: Mapped[str] = mapped_column(String(36), index=True)
    text: Mapped[str] = mapped_column(Text)
    # Authored text is separated from quoted/forwarded evidence before task control routing.
    authored_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    media_json: Mapped[str] = mapped_column(Text, default="")
    tts_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    status: Mapped[str] = mapped_column(String(24), default="queued")


class IMOutbound(Base, TimestampMixin, WorkspaceScopedMixin):
    __tablename__ = "im_outbound"
    id: Mapped[str] = mapped_column(ForeignKey("im_inbound.id"), primary_key=True)
    text: Mapped[str] = mapped_column(Text)
    media_json: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(24), default="queued")
    first_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    receipt: Mapped[str | None] = mapped_column(String(128))


class IMMessageContext(Base):
    __tablename__ = "im_message_contexts"
    inbound_id: Mapped[str] = mapped_column(
        ForeignKey("im_inbound.id", ondelete="CASCADE"),
        primary_key=True,
    )
    context_token: Mapped[str] = mapped_column(Text)


class ChannelConversation(Base, TimestampMixin, WorkspaceScopedMixin):
    """Independent external communication space (WeChat / Feishu DM or group)."""

    __tablename__ = "channel_conversations"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "user_id",
            "platform",
            "external_conversation_id",
            name="uq_channel_conversation_identity",
        ),
        Index("ix_channel_conversations_ws_user_last", "workspace_id", "user_id", "last_message_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    platform: Mapped[str] = mapped_column(String(32), index=True)
    connection: Mapped[str] = mapped_column(String(64), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    external_conversation_id: Mapped[str] = mapped_column(String(192))
    title: Mapped[str] = mapped_column(String(160))
    default_session_id: Mapped[str | None] = mapped_column(
        ForeignKey("chat_sessions.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    last_message_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_message_preview: Mapped[str] = mapped_column(Text, default="")
    hidden_from_hub: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())


class ChannelMessage(Base, TimestampMixin, WorkspaceScopedMixin):
    """Durable communication ledger entry independent of AgentSession lifecycle."""

    __tablename__ = "channel_messages"
    __table_args__ = (
        Index("ix_channel_messages_conv_created", "conversation_id", "created_at"),
        Index("ix_channel_messages_ws_ext", "workspace_id", "external_message_id"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    conversation_id: Mapped[str] = mapped_column(
        ForeignKey("channel_conversations.id", ondelete="CASCADE"),
        index=True,
    )
    direction: Mapped[str] = mapped_column(String(16))  # inbound | outbound
    sender_role: Mapped[str] = mapped_column(String(24), default="user")  # user | assistant | operator | system
    external_message_id: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    # Plain session/message IDs (no CASCADE delete) so deleting/archiving a normal session preserves ledger history.
    source_kind: Mapped[str] = mapped_column(String(32), default="channel_chat")
    sender_agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    delivery_mode: Mapped[str] = mapped_column(String(24), default="relay")
    source_session_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    source_message_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    source_title: Mapped[str | None] = mapped_column(String(255), nullable=True)
    text: Mapped[str] = mapped_column(Text, default="")
    reply_to_message_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    reply_to_preview: Mapped[dict | None] = mapped_column(LenientJSON, nullable=True)
    # pending | sending | accepted | delivered | partial_failed | failed
    delivery_status: Mapped[str] = mapped_column(String(24), default="accepted", index=True)
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)


class ChannelMessagePart(Base, TimestampMixin, WorkspaceScopedMixin):
    """Structured media/file/card component attached to a ChannelMessage."""

    __tablename__ = "channel_message_parts"
    __table_args__ = (
        Index("ix_channel_message_parts_msg_ord", "channel_message_id", "ordinal"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    channel_message_id: Mapped[str] = mapped_column(
        ForeignKey("channel_messages.id", ondelete="CASCADE"),
        index=True,
    )
    ordinal: Mapped[int] = mapped_column(Integer, default=0)
    part_type: Mapped[str] = mapped_column(String(24), default="file")  # text | image | file | audio | video | card
    file_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    filename: Mapped[str | None] = mapped_column(String(255), nullable=True)
    mime_type: Mapped[str | None] = mapped_column(String(128), nullable=True)
    payload: Mapped[dict | None] = mapped_column(LenientJSON, nullable=True)
    delivery_status: Mapped[str] = mapped_column(String(24), default="accepted")
    external_item_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)


class ChannelDeliveryRecord(Base, TimestampMixin, WorkspaceScopedMixin):
    """Delivery state, retry counter, and idempotency record for an outbound ChannelMessage."""

    __tablename__ = "channel_delivery_records"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    channel_message_id: Mapped[str] = mapped_column(
        ForeignKey("channel_messages.id", ondelete="CASCADE"),
        unique=True,
        index=True,
    )
    idempotency_key: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(24), default="pending", index=True)
    retry_count: Mapped[int] = mapped_column(Integer, default=0)
    platform_receipt: Mapped[str | None] = mapped_column(String(128), nullable=True)
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class IMQuoteCache(Base, TimestampMixin):
    """Local cache for quoted IM message text (30d) and media metadata (7d)."""

    __tablename__ = "im_quote_cache"
    __table_args__ = (
        UniqueConstraint("connection", "message_id", name="uq_im_quote_cache_msg"),
        Index("ix_im_quote_cache_conn_exp", "connection", "text_expires_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    connection: Mapped[str] = mapped_column(String(64), index=True)
    message_id: Mapped[str] = mapped_column(String(128))
    sender: Mapped[str] = mapped_column(String(192), default="")
    chat_id: Mapped[str | None] = mapped_column(String(192), nullable=True)
    text: Mapped[str] = mapped_column(Text, default="")
    media_json: Mapped[str] = mapped_column(Text, default="")
    text_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    media_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class IMCardAction(Base, TimestampMixin, WorkspaceScopedMixin):
    """An expiring, single-use capability for exactly one original IM reply."""

    __tablename__ = "im_card_actions"
    __table_args__ = (
        UniqueConstraint("inbound_id", "action", name="uq_im_card_action_target"),
        UniqueConstraint("token_hash", name="uq_im_card_action_token"),
        Index("ix_im_card_action_expiry", "expires_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    inbound_id: Mapped[str] = mapped_column(ForeignKey("im_inbound.id", ondelete="CASCADE"), index=True)
    binding_id: Mapped[str] = mapped_column(String(36), index=True)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("channel_conversations.id", ondelete="CASCADE"))
    connection: Mapped[str] = mapped_column(String(64))
    operator_open_id: Mapped[str] = mapped_column(String(192))
    chat_id: Mapped[str] = mapped_column(String(192))
    message_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    action: Mapped[str] = mapped_column(String(32))
    token_hash: Mapped[str] = mapped_column(String(64))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    outcome: Mapped[str] = mapped_column(String(32), default="pending")


class IMCommandAudit(Base, TimestampMixin, WorkspaceScopedMixin):
    """Deterministic audit log for rule-based IM commands that bypass LLM inference."""

    __tablename__ = "im_command_audits"
    __table_args__ = (
        Index("ix_im_command_audits_ws_created", "workspace_id", "created_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    binding_id: Mapped[str] = mapped_column(String(36), index=True)
    connection: Mapped[str] = mapped_column(String(64))
    channel: Mapped[str] = mapped_column(String(32))
    sender: Mapped[str] = mapped_column(String(192))
    command_name: Mapped[str] = mapped_column(String(64))
    raw_text: Mapped[str] = mapped_column(Text, default="")
    args_text: Mapped[str] = mapped_column(Text, default="")
    result_text: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(24), default="executed")


class FeishuUserOAuthToken(Base, TimestampMixin, WorkspaceScopedMixin):
    """Encrypted per-user Feishu OAuth tokens for user-scoped Docs/Calendar/Task/Mail APIs."""

    __tablename__ = "feishu_user_oauth_tokens"
    __table_args__ = (
        UniqueConstraint("workspace_id", "user_id", name="uq_feishu_user_oauth_ws_user"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    domain: Mapped[str] = mapped_column(String(16), default="feishu")
    open_id: Mapped[str | None] = mapped_column(String(192), nullable=True)
    union_id: Mapped[str | None] = mapped_column(String(192), nullable=True)
    name: Mapped[str | None] = mapped_column(String(160), nullable=True)
    scope: Mapped[str] = mapped_column(Text, default="")
    access_token_ciphertext: Mapped[str] = mapped_column(Text)
    refresh_token_ciphertext: Mapped[str] = mapped_column(Text, default="")
    secret_algorithm: Mapped[str] = mapped_column(String(64))
    secret_key_provider: Mapped[str] = mapped_column(String(64))
    secret_key_version: Mapped[int] = mapped_column(Integer)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    refresh_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
