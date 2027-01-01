import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PromptInput } from '@/components/ai-elements/prompt-input';
import { ComposerActionMenu } from "./composer-action-menu";

const menuLabel = "打开对话功能菜单";

it('keeps the phone camera and gallery inputs mounted when the menu closes and invokes the file chooser', async () => {
  const file = vi.fn();
  const { container } = render(<TooltipProvider><PromptInput onSubmit={vi.fn()}>
    <ComposerActionMenu phone onAttach={file}>其他动作</ComposerActionMenu>
  </PromptInput></TooltipProvider>);
  const open = () => {
    const trigger = screen.getByRole('button', { name: menuLabel });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: 'touch', ctrlKey: false });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(trigger);
  };
  for (const [name, selector] of [['拍照', '[capture="environment"]'], ['相册', '[multiple]']]) {
    const input = container.querySelector<HTMLInputElement>(`input[accept="image/*"]${selector}`)!;
    const click = vi.spyOn(input, 'click');
    open();
    fireEvent.click(await screen.findByRole('menuitem', { name }));
    expect(click).toHaveBeenCalledOnce();
    expect(input).toBeInTheDocument();
    expect(screen.queryByRole('menu')).toBeNull();
  }
  fireEvent.keyDown(screen.getByRole('button', { name: menuLabel }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '文件' }));
  expect(file).toHaveBeenCalledOnce();
});

it('keeps the phone backdrop through touch release, then dismisses on click', async () => {
  render(<TooltipProvider><PromptInput onSubmit={vi.fn()}>
    <ComposerActionMenu phone>其他动作</ComposerActionMenu>
  </PromptInput></TooltipProvider>);
  fireEvent.click(screen.getByRole('button', { name: menuLabel }));
  const menu = await screen.findByRole('menu');
  const backdrop = menu.closest('[data-radix-popper-content-wrapper]')!;
  // Radix attaches the document's outside-pointer listener on the next task.
  await new Promise(resolve => setTimeout(resolve, 0));
  fireEvent.pointerDown(backdrop, { pointerType: 'touch', button: 0 });
  fireEvent.pointerUp(backdrop, { pointerType: 'touch', button: 0 });
  expect(menu).toBeInTheDocument();
  fireEvent.click(backdrop);
  expect(menu).not.toBeInTheDocument();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("caps the open menu to the space on either side of its trigger and updates on resize", async () => {
  vi.stubGlobal("innerHeight", 550);
  render(<TooltipProvider><ComposerActionMenu>菜单内容</ComposerActionMenu></TooltipProvider>);
  const trigger = screen.getByRole("button", { name: menuLabel });
  let top = 260;
  vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => new DOMRect(60, top, 36, 36));

  fireEvent.keyDown(trigger, { key: "Enter" });
  const menu = await screen.findByRole("menu", { name: menuLabel });
  expect(menu.style.getPropertyValue("--chat-plus-menu-above")).toBe("248px");
  expect(menu.style.getPropertyValue("--chat-plus-menu-below")).toBe("242px");

  vi.stubGlobal("innerHeight", 360);
  top = 45;
  fireEvent(window, new Event("resize"));
  expect(menu.style.getPropertyValue("--chat-plus-menu-above")).toBe("33px");
  expect(menu.style.getPropertyValue("--chat-plus-menu-below")).toBe("267px");
});
