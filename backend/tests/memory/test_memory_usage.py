"""Ordinary requests must not inherit unrequested historical themes."""
from datetime import timedelta
from types import SimpleNamespace

import pytest

from app.domain.models import utc_now
from app.services.memory_usage import memory_usage
from app.services.memory_batching import extraction_readiness


@pytest.mark.parametrize("theme", ["赛车", "烹饪", "音乐", "足球", "科幻"])
@pytest.mark.parametrize("query", ["做个动画", "做一个海浪动画", "帮我写个故事", "设计一个网页"])
def test_unrequested_theme_is_never_inserted(theme, query):
    decision = memory_usage(query, f"用户喜欢{theme}题材。", memory_type="learning_preference", semantic=0.99)
    assert not decision.allowed


@pytest.mark.parametrize("query", ["按我喜欢的主题做个动画", "根据我的偏好推荐题材"])
def test_user_can_authorize_personalized_suggestions(query):
    decision = memory_usage(query, "用户喜欢赛车题材。", memory_type="learning_preference")
    assert decision.allowed and decision.allowed_effect == "theme_suggestion"


@pytest.mark.parametrize("query", ["按我的偏好做海浪动画", "按我的喜好做动画，但不要赛车", "做动画，不要按我的偏好"])
def test_current_topic_and_exclusion_override_personalization(query):
    assert not memory_usage(query, "用户喜欢赛车题材。", memory_type="learning_preference").allowed


def test_mixed_theme_and_style_cannot_bypass_theme_gate():
    assert not memory_usage("做个动画", "用户喜欢赛车和简洁讲解。", policy={"allowed_effect": "presentation"}).allowed


def test_real_presentation_preference_keeps_working():
    decision = memory_usage("做个动画", "用户喜欢简洁讲解。", memory_type="learning_preference")
    assert decision.allowed and decision.allowed_effect == "presentation"


def test_english_presentation_preference_is_preserved():
    decision = memory_usage("Create an animation", "I prefer concise explanations", memory_type="learning_preference")
    assert decision.allowed and decision.allowed_effect == "presentation"


@pytest.mark.parametrize("statement", ["回复尽量简洁", "Use concise explanations"])
def test_explicitly_saved_presentation_instruction_is_preserved(statement):
    decision = memory_usage("做个动画", statement, memory_type="learning_preference", preference_verified=True)
    assert decision.allowed and decision.allowed_effect == "presentation"


def test_weak_semantic_similarity_does_not_count_as_applicability():
    assert not memory_usage("做个动画", "PostgreSQL 事务隔离", semantic=0.3).allowed


def test_user_correction_does_not_turn_into_global_dislike():
    decision = memory_usage("这次不要太简洁，详细讲", "用户喜欢简洁讲解。", memory_type="learning_preference")
    assert not decision.allowed


def test_task_id_alone_cannot_reuse_previous_theme():
    assert not memory_usage("做个动画", "用户完成过赛车游戏项目。", memory_type="event_summary", same_task=True, same_conversation=True).allowed
    assert memory_usage("继续上次的任务", "用户完成过赛车游戏项目。", memory_type="event_summary", same_task=True, same_conversation=True).allowed
    assert not memory_usage("换个任务，做个动画", "用户完成过赛车游戏项目。", memory_type="event_summary", same_task=True, same_conversation=True).allowed


@pytest.mark.parametrize("query", ["继续讲微积分", "继续上次", "上次做赛车，这次做个动画", "不要继续上次项目，做个动画"])
def test_continuation_is_not_blanket_authorization_for_tastes(query):
    assert not memory_usage(query, "用户喜欢赛车题材。", memory_type="learning_preference", same_conversation=True).allowed


def test_preference_evidence_cannot_borrow_a_topic_from_another_clause():
    from app.services.memory_usage import evidence_has_preference
    assert not evidence_has_preference("我喜欢烹饪，赛车很难", "用户喜欢赛车")


def test_explicit_question_can_recall_preferences():
    assert memory_usage("我喜欢什么题材？", "用户喜欢赛车题材。", memory_type="learning_preference").allowed


def test_disable_personalization_also_excludes_presentation_preferences():
    assert not memory_usage("做个动画，不要按我的偏好", "用户喜欢简洁讲解。", memory_type="learning_preference").allowed


def test_personal_identifier_does_not_answer_a_preference_even_with_high_cosine():
    fact = '我的笔记代号是星芒。'
    assert not memory_usage('我提过自己喜欢潜水吗？',fact,semantic=.99).allowed
    assert memory_usage('我的笔记叫什么代号？我喜欢什么？',fact,semantic=.99).allowed
    assert memory_usage('我还提过星芒这个代号吗？',fact,semantic=.99).allowed


def test_referenced_document_is_not_the_users_preference():
    assert memory_usage("用户偏好研究", "本文讨论用户偏好，作者喜欢赛车", memory_type="external_reference", preference_verified=False).allowed


def _batch(count=1, *, age=0, text="调整这个项目", closed=False):
    now = utc_now()
    messages = [SimpleNamespace(content=text, created_at=now - timedelta(seconds=age)) for _ in range(count)]
    session = SimpleNamespace(status="closed" if closed else "active", closed_at=now if closed else None, updated_at=messages[-1].created_at)
    settings = SimpleNamespace(memory_extraction_idle_seconds=900, memory_extraction_min_user_turns=10)
    return messages, session, settings, now


def test_batch_waits_for_enough_turns_or_idle_without_model():
    messages, session, settings, now = _batch(9)
    result = extraction_readiness(messages, session, settings, now=now)
    assert not result.ready and result.reason == "batch_deferred" and result.retry_after_seconds == 900
    messages, session, settings, now = _batch(10)
    assert extraction_readiness(messages, session, settings, now=now).ready
    messages, session, settings, now = _batch(1, age=901)
    assert extraction_readiness(messages, session, settings, now=now).reason == "idle"


@pytest.mark.parametrize("text,closed", [("请记住我喜欢简洁讲解", False), ("这个任务完成了", False), ("换个任务做动画", False), ("项目完成", True)])
def test_explicit_edits_and_task_boundaries_do_not_wait(text, closed):
    messages, session, settings, now = _batch(text=text, closed=closed)
    assert extraction_readiness(messages, session, settings, now=now).ready


@pytest.mark.parametrize("statement", [
    "用户喜欢用流式 SVG 图解抽象概念",
    "用户喜欢回答更温暖自然",
    "I prefer warmer answers",
    "以后回答多举例。",
])
def test_verified_presentation_does_not_need_topic_overlap(statement):
    for verified in (True, False):
        decision = memory_usage("解释什么是梯度下降", statement, memory_type="learning_preference",
                                preference_verified=verified)
        assert decision.allowed is verified
        if verified:
            assert decision.allowed_effect == "presentation"


@pytest.mark.parametrize("statement", ["我喜欢自然。", "用户喜欢用温暖语气讲解赛车。", "用户喜欢用图解讲解赛车。"])
def test_tone_and_visual_keywords_do_not_promote_topic_to_presentation(statement):
    assert not memory_usage("解释什么是梯度下降", statement, memory_type="learning_preference").allowed


@pytest.mark.parametrize("text,ready", [
    ("以后回答多举例。", True),
    ("今后讲解用流式 SVG 图解抽象概念。", True),
    ("回复多举例。", False),
    ("这次回答多举例。", False),
    ("假设以后回答多举例。", False),
    ("他说：‘以后回答多举例。’", False),
    ("> 以后回答多举例。", False),
])
def test_only_direct_durable_presentation_requests_accelerate_extraction(text, ready):
    messages, session, settings, now = _batch(text=text)
    result = extraction_readiness(messages, session, settings, now=now)
    assert result.ready is ready
    if ready:
        assert result.reason == "explicit_presentation_preference"


def test_later_turn_cannot_postpone_an_unprocessed_explicit_memory_edit():
    messages, session, settings, now = _batch(2)
    messages[0].content = "请记住我喜欢简洁讲解"
    assert extraction_readiness(messages, session, settings, now=now).reason == "explicit_memory_intent"


@pytest.mark.parametrize("statement", [
    "用户偏好图文并茂形式的回答，希望解释和内容配有图片/图表。",
    "用户明确表示喜欢由助手制作交互卡片进行学习或介绍内容。",
    "用户希望回答内容既丰富充实，又生成快速，不要冗长拖沓。",
    "用户明确希望回答中尽可能使用流式SVG生成图示，与文字配合来讲解内容。",
    "用户要求SVG图示尽量按复合竖屏手机的观感设计，避免尺寸过小导致看不清。",
    "用户要求：每次回答100%由HTML或流式SVG组成，必须图文并茂，不要纯文字回答。",
])
def test_visual_and_format_presentation_preferences_are_recalled(statement):
    decision = memory_usage("今天宁波天气咋样", statement, memory_type="learning_preference", preference_verified=True)
    assert decision.allowed and decision.allowed_effect == "presentation"


def test_stale_hypothesis_policy_on_verified_presentation_preference_is_rescued():
    decision = memory_usage(
        "今天宁波天气咋样",
        "用户要求：每次回答100%由HTML或流式SVG组成，必须图文并茂，不要纯文字回答。",
        memory_type="learning_preference",
        policy={"version": 1, "role": "hypothesis", "status": "candidate", "allowed_effect": "none"},
        preference_verified=True,
    )
    assert decision.allowed and decision.allowed_effect == "presentation"


def test_self_identity_and_colloquial_preference_recall():
    fact = memory_usage("我是谁", "用户自称“君子兰”，作为其稳定个人称呼。", memory_type="semantic_memory")
    assert fact.allowed and fact.reason == "self_profile_recall"
    pref = memory_usage("我是君子兰，我有啥偏好和事情", "用户喜欢赛车题材。", memory_type="learning_preference")
    assert pref.allowed and pref.reason == "explicit_preference_recall"


@pytest.mark.parametrize("content", [
    "用户儿子是软件工程专业双非二本院校学生，自己制作过开源项目。",
    "用户明确表示当前模型/软件是由其儿子开发出来的。",
])
def test_biographical_family_facts_are_not_misclassified_as_task_episodes(content):
    decision = memory_usage("我是君子兰，我有啥偏好和事情", content, memory_type="semantic_memory")
    assert decision.allowed and decision.allowed_effect == "context"
