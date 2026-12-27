import { afterEach, expect, it, vi } from 'vitest';
import { trackConversationQuestions } from './conversation-question-tracker';

afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

it('coalesces scroll bursts, locates a present question, and cancels unmounted work', () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  document.body.innerHTML = '<div id="conversation-jump-old"></div><div id="conversation-jump-current"></div>';
  const old = vi.spyOn(document.getElementById('conversation-jump-old')!, 'getBoundingClientRect').mockReturnValue({ top: -1000 } as DOMRect);
  const current = vi.spyOn(document.getElementById('conversation-jump-current')!, 'getBoundingClientRect').mockReturnValue({ top: 300 } as DOMRect);
  const select = vi.fn();
  const stop = trackConversationQuestions(['missing', 'old', 'current'], select);
  for (let i = 0; i < 30; i++) window.dispatchEvent(new Event('scroll'));
  expect(frames.size).toBe(1);
  const [id, callback] = [...frames][0]; frames.delete(id); callback(0);
  expect(old).toHaveBeenCalledTimes(1);
  expect(current).toHaveBeenCalledTimes(1);
  expect(select).toHaveBeenCalledWith('current');
  window.dispatchEvent(new Event('resize'));
  expect(frames.size).toBe(1);
  stop();
  expect(frames.size).toBe(0);
  window.dispatchEvent(new Event('scroll'));
  expect(frames.size).toBe(0);
});
