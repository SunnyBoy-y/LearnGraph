import { expect, it } from 'vitest';
import { groupPartsForDisplay, partitionMessageParts } from './chat-message-parts';
import type { MessagePart } from '@/types/sessions';

it('keeps model updates visible while filtering private reasoning, live and on reload', () => {
  const parts: MessagePart[] = [
    {id:'p', sequence:1, type:'text', status:'completed', content:'plan', data:{kind:'plan_narration'}},
    {id:'f', sequence:2, type:'sandbox_artifact', status:'completed', data:{file_id:'abc',size_bytes:99}},
    {id:'a', sequence:3, type:'text', status:'completed', content:'<think>hidden</think>ok', data:{kind:'final_answer'}},
  ];
  for (const live of [true,false]) {
    const segments = groupPartsForDisplay(parts,{live});
    expect(segments.find(p => p.kind === 'parts')?.parts.map(p => p.content).join('')).toBe('planok');
    expect(JSON.stringify(segments)).not.toContain('hidden');
  }
  expect(partitionMessageParts(parts).answerParts.map(p=>p.content).join('')).toBe('planok');
});
