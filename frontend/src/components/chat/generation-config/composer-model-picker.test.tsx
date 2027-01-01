import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ComposerModelPicker } from './composer-model-picker';

function setup(overrides: Partial<ComponentProps<typeof ComposerModelPicker>> = {}) {
  const callbacks = {
    onModeChange: vi.fn(), onModelChange: vi.fn(), onThinkingChange: vi.fn(),
    onRefreshModels: vi.fn(), onManageModels: vi.fn(),
  };
  function Harness() {
    const [open, setOpen] = useState(true);
    return <ComposerModelPicker open={open} onOpenChange={setOpen} phone={false}
      trigger={<button type="button">配置</button>}
      groups={[
        { id: 'one', label: '第一家', models: [{ id: 'a', label: '主模型' }] },
        { id: 'two', label: '第二家', models: [{ id: 'b', label: '远程模型', remote: false }, { id: 'c', label: '备用模型' }] },
      ]} providerId="one" modelId="a" responseMode="agentic" supportsAgent
      thinkingMode="low" thinkingModes={['low', 'high']} {...callbacks} {...overrides} />;
  }
  render(<Harness />);
  return callbacks;
}

describe('main composer model picker', () => {
  it('tracks only the grip pointer, snaps back on cancellation and dismisses on a long pull', () => {
    const actions = setup({ phone: true });
    const panel = screen.getByRole('dialog');
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 400, 760, 420));
    const grip = screen.getByRole('button', { name: '展开面板' });
    const start = () => fireEvent.pointerDown(grip, { button: 0, pointerId: 3, isPrimary: true, clientY: 410 });
    const move = (clientY: number) => fireEvent.pointerMove(grip, { pointerId: 3, clientY });
    const release = (clientY: number) => fireEvent.pointerUp(grip, { pointerId: 3, clientY });
    start();
    fireEvent.pointerMove(grip, { pointerId: 5, clientY: 555 });
    expect(panel).not.toHaveAttribute('data-dragging');
    move(550);
    expect(panel.style.getPropertyValue('--sheet-pull')).toBe('140px');
    fireEvent.pointerCancel(grip, { pointerId: 3 });
    expect(panel.style.getPropertyValue('--sheet-pull')).toBe('');
    expect(panel).not.toHaveAttribute('data-dragging');
    start(); move(425); release(425);
    fireEvent.click(grip, { detail: 1 });
    expect(grip).toHaveAttribute('aria-expanded', 'false');
    start(); move(350); release(350);
    fireEvent.click(grip, { detail: 1 });
    expect(grip).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(grip, { detail: 0 });
    expect(grip).toHaveAttribute('aria-expanded', 'false');
    start(); move(550); release(550);
    expect(panel).not.toBeInTheDocument();
    expect(actions.onModeChange).not.toHaveBeenCalled();
    expect(actions.onThinkingChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '配置' }));
    expect(screen.getByRole('button', { name: '展开面板' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the two response modes apart from model-specific effort stops on a phone sheet', () => {
    const actions = setup({ phone: true });
    expect(screen.getByRole('dialog', { name: '模型与响应' })).toHaveAttribute('data-slot', 'sheet-content');
    const modes = within(screen.getByRole('group', { name: '响应模式' })).getAllByRole('button');
    expect(modes.map(button => button.textContent)).toEqual(['极速', '智能体']);
    expect(modes[1]).toHaveAttribute('aria-pressed', 'true');
    const efforts = within(screen.getByRole('group', { name: '思考强度' })).getAllByRole('button');
    expect(efforts.map(button => button.textContent)).toEqual(['低', '高']);
    fireEvent.click(efforts[1]);
    expect(actions.onThinkingChange).toHaveBeenCalledWith('high');
    expect(actions.onModeChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('switch'));
    expect(actions.onThinkingChange).toHaveBeenLastCalledWith('off');
    fireEvent.click(modes[0]);
    expect(actions.onModeChange).toHaveBeenCalledWith('fast');
    fireEvent.click(screen.getByText('完成'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not offer an unusable mode selector or an off switch for a required non-agent model', () => {
    setup({ phone: true, supportsAgent: false, thinkingRequired: true, responseMode: 'thinking' });
    expect(screen.queryByRole('group', { name: '响应模式' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByRole('button', { name: '高' })).toBeEnabled();
    fireEvent.click(screen.getByText('主模型'));
    expect(screen.getByRole('textbox')).not.toHaveFocus();
  });

  it('filters by provider on desktop and accepts the first enabled real ID after composition', async () => {
    const actions = setup({ responseMode: 'fast', thinkingMode: 'off' });
    expect(screen.queryByRole('button', { name: '展开面板' })).toBeNull();
    expect(screen.getByRole('button', { name: '高' })).toBeDisabled();
    fireEvent.click(screen.getByText('主模型'));
    const search = screen.getByRole('textbox', { name: '搜索模型' });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: '第二家' } });
    expect(screen.queryByText('主模型')).toBeNull();
    expect(screen.getByRole('button', { name: '远程模型' })).toBeDisabled();
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
    expect(actions.onModelChange).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(actions.onModelChange).toHaveBeenCalledWith('two', 'c');
    await waitFor(() => expect(screen.getByRole('button', { name: /主模型/ })).toHaveFocus());
    fireEvent.click(screen.getByText('管理模型'));
    expect(actions.onManageModels).toHaveBeenCalledOnce();
  });

  it.each([{ modelOnly: true }, { image: true }])('opens direct lists without response modes, retains refresh and closes after selection: %s', props => {
    const actions = setup({ ...props, modelError: true });
    expect(screen.queryByText('响应模式')).toBeNull();
    fireEvent.click(screen.getByText(/点击重新载入/));
    expect(actions.onRefreshModels).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('备用模型'));
    expect(actions.onModelChange).toHaveBeenCalledWith('two', 'c');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
