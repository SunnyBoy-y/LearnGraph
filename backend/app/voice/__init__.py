"""Optional voice contracts.

The service is imported by the API router only; keeping package import light
lets policy/schema tooling run in environments that do not install SQLAlchemy
or the optional Pipecat runtime.
"""

from .schemas import (
    VOICE_EVENT_TYPES,
    ClientEnvironment,
    RTVIEventEnvelope,
    ThinkingMode,
    VoiceEventReplayResponse,
    VoiceEventResponse,
    VoiceResultDeliveryRequest,
    VoiceResultDeliveryView,
    VoiceResultListResponse,
    VoiceResultView,
    VoiceSession,
    VoiceSessionCreateRequest,
    VoiceSessionPreferencesRequest,
    VoiceTaskApprovalRequest,
    VoiceTaskCancelRequest,
    VoiceTaskDeliveryPolicyRequest,
    VoiceTaskLink,
    VoiceTaskRevisionRequest,
    VoiceTaskStartRequest,
    VoiceTaskStatusRequest,
    VoiceTaskView,
)

__all__ = [
    "VOICE_EVENT_TYPES",
    "ClientEnvironment",
    "RTVIEventEnvelope",
    "ThinkingMode",
    "VoiceEventReplayResponse",
    "VoiceEventResponse",
    "VoiceResultDeliveryRequest",
    "VoiceResultDeliveryView",
    "VoiceResultListResponse",
    "VoiceResultView",
    "VoiceSession",
    "VoiceSessionCreateRequest",
    "VoiceSessionPreferencesRequest",
    "VoiceTaskApprovalRequest",
    "VoiceTaskCancelRequest",
    "VoiceTaskDeliveryPolicyRequest",
    "VoiceTaskLink",
    "VoiceTaskRevisionRequest",
    "VoiceTaskStartRequest",
    "VoiceTaskStatusRequest",
    "VoiceTaskView",
]
