import { describe, expect, it } from 'vitest';
import type { Message } from '@/types/sessions';
import { findOptimisticCounterpart, findPersistedUserTwin } from './chat-message-cache';

function user(id: string, trace: Message['provider_trace'] = {}): Message {
  return {
    id, workspace_id: 'workspace', session_id: 'session', parent_message_id: null,
    role: 'user', version: 1, status: 'completed', content: '同一个问题',
    parts: [], provider_trace: trace, created_at: '2026-12-22T01:00:00Z',
  };
}

describe('optimistic turn identity', () => {
  it('does not reconcile a repeated question with a turn that existed before sending', () => {
    const previous = user('previous');
    const pending = user('temp-user', { optimistic_after_message_id: previous.id });
    expect(findPersistedUserTwin(pending, [previous])).toBeUndefined();
  });

  it('reconciles only the new repeated turn when history arrives before acceptance', () => {
    const previous = user('previous');
    const current = user('current');
    const pending = user('temp-user', { optimistic_after_message_id: previous.id });
    expect(findPersistedUserTwin(pending, [previous, current])).toBe(current);
  });

  it('waits for an authoritative id when the send boundary is outside the loaded history', () => {
    const pending = user('temp-user', { optimistic_after_message_id: 'outside-window' });
    expect(findPersistedUserTwin(pending, [user('older')])).toBeUndefined();
  });

  it('keeps the accepted id even when a newer turn repeats its text', () => {
    const accepted = user('accepted');
    const pending = user('temp-user', { optimistic_persisted_message_id: accepted.id });
    expect(findPersistedUserTwin(pending, [accepted, user('newer')])).toBe(accepted);
    expect(findPersistedUserTwin(pending, [user('newer')])).toBeUndefined();
  });

  it('does not infer an old answer as the new repeated question response', () => {
    const previous = user('previous');
    const pending = user('temp-user', { optimistic_after_message_id: previous.id });
    const answer = { ...user('previous-answer'), role: 'assistant' as const, parent_message_id: previous.id };
    const pendingAnswer = { ...user('temp-answer'), role: 'assistant' as const, parent_message_id: pending.id };
    const twin = findPersistedUserTwin(pending, [previous, answer]);
    const parents = new Map(twin ? [[pending.id, twin.id]] : []);
    expect(findOptimisticCounterpart(pendingAnswer, [previous, answer], parents)).toBeUndefined();
  });

  it('can reconcile the first user turn without a prior send boundary', () => {
    const current = user('current');
    expect(findPersistedUserTwin(user('temp-user', { optimistic_after_message_id: null }), [current])).toBe(current);
  });

  it.each(['workspace_id', 'session_id'] as const)('does not match identical text across %s', (field) => {
    expect(findPersistedUserTwin(user('temp-user'), [{ ...user('other'), [field]: 'other' }])).toBeUndefined();
  });
});
