import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useMobileChatViewport } from './use-mobile-chat-viewport';

const root = document.documentElement;

function setup() {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  const layoutHeight = vi.spyOn(root, 'clientHeight', 'get').mockReturnValue(844);
  vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(390);
  const main = document.createElement('main');
  main.className = 'workspace-main--chat';
  const canvas = document.createElement('div');
  const input = document.createElement('textarea');
  canvas.append(input);
  main.append(canvas);
  document.body.append(main);
  const ref = { current: canvas };
  const { unmount } = renderHook(() => useMobileChatViewport(ref, true));
  const resize = (height: number) => {
    viewport.height = height;
    viewport.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(32);
  };
  return { main, input, layoutHeight, viewport, resize, unmount };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('does not lift on hardware focus or small browser chrome changes and clears portal geometry', () => {
  const { input, main, resize, unmount } = setup();
  input.focus();
  resize(844);
  expect(main.style.getPropertyValue('--chat-visible-height')).toBe('844px');
  expect(main).not.toHaveAttribute('data-chat-keyboard');
  resize(805);
  expect(main).not.toHaveAttribute('data-chat-keyboard');
  unmount();
  resize(500);
  expect(main.style.getPropertyValue('--chat-visible-height')).toBe('');
  expect(root.style.getPropertyValue('--chat-sheet-inset')).toBe('');
  expect(root.style.getPropertyValue('--chat-sheet-height')).toBe('');
});

it('fits overlay keyboards using the visible bottom, ignores zoom and restores when dismissed without blur', () => {
  const { input, main, viewport, resize } = setup();
  input.focus();
  viewport.offsetTop = 12;
  resize(500);
  expect(main).toHaveAttribute('data-chat-keyboard');
  expect(main.style.getPropertyValue('--chat-visible-height')).toBe('512px');
  expect(root.style.getPropertyValue('--chat-sheet-inset')).toBe('332px');
  expect(root.style.getPropertyValue('--chat-sheet-height')).toBe('500px');
  viewport.scale = 1.5;
  resize(400);
  expect(main).not.toHaveAttribute('data-chat-keyboard');
  expect(root.style.getPropertyValue('--chat-sheet-inset')).toBe('');
  viewport.offsetTop = 0;
  viewport.scale = 1;
  resize(844);
  expect(main).not.toHaveAttribute('data-chat-keyboard');
  expect(main.style.getPropertyValue('--chat-bottom-safe-area')).toBe('');
});

it('does not inset a second time when Android adjustResize has already reduced the layout', () => {
  const { input, main, layoutHeight, resize } = setup();
  input.focus();
  layoutHeight.mockReturnValue(510);
  resize(510);
  expect(main).toHaveAttribute('data-chat-keyboard');
  expect(main.style.getPropertyValue('--chat-visible-height')).toBe('510px');
  expect(root.style.getPropertyValue('--chat-sheet-inset')).toBe('0px');
  layoutHeight.mockReturnValue(844);
  resize(844);
  expect(main).not.toHaveAttribute('data-chat-keyboard');
});
