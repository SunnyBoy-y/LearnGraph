import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { NativeConnectionMenuItem } from "./native-connection-menu-item";

vi.mock("@/lib/i18n", () => ({ useI18n: () => ({ tx: (zh: string) => zh }) }));
afterEach(() => { cleanup(); Reflect.deleteProperty(window, "LearnGraphConnection"); });
function menu(onNavigate?: () => void) {
  return render(<DropdownMenu open><DropdownMenuTrigger>Profile</DropdownMenuTrigger>
    <DropdownMenuContent><NativeConnectionMenuItem onNavigate={onNavigate} /></DropdownMenuContent>
  </DropdownMenu>);
}
it("does not add a dead connection action to normal browsers", () => {
  menu();
  expect(screen.queryByRole("menuitem")).toBeNull();
});
it("uses the existing menu item and opens native settings after closing navigation", () => {
  const order: string[] = [];
  const postMessage = vi.fn((message: string) => order.push(message));
  Object.assign(window, { LearnGraphConnection: { postMessage } });
  menu(() => order.push("navigate"));
  const item = screen.getByRole("menuitem", { name: /服务器连接/ });
  expect(item).toHaveAttribute("data-native-connection-settings", "");
  expect(item).toHaveTextContent(window.location.host);
  fireEvent.click(item);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith("open");
  expect(order).toEqual(["navigate", "open"]);
});
