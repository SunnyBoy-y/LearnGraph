import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { applyNativeSetting, readNativeSettings, type NativeSetting } from "@/api/native-settings";
import { readLocalAppearance } from "@/lib/appearance";
import { renderWithProviders } from "@/test/render";
import { NativeSettingsPanel } from "./native-settings-panel";

vi.mock("@/api/native-settings", () => ({
  readNativeSettings: vi.fn(),
  applyNativeSetting: vi.fn(),
}));

let remotePrefs: { theme: string; colorTheme: string; customColor: string };
let revision = 0;

function mockControls(): NativeSetting[] {
  return [
    {
      key: "appearance.theme",
      available: true,
      label: "界面主题",
      category: "外观与主题",
      component: "theme_picker",
      value: remotePrefs.theme,
      options: [
        { value: "light", label: "明亮" },
        { value: "dark", label: "深色" },
        { value: "system", label: "跟随系统" },
      ],
      revision: `rev:${revision}`,
      editable: true,
      apply_mode: "immediate",
    },
    {
      key: "appearance.color_theme",
      available: true,
      label: "主题配色",
      category: "外观与主题",
      component: "color_theme_picker",
      value: remotePrefs.colorTheme,
      custom_color: remotePrefs.customColor,
      options: [
        { value: "mono", label: "石墨" },
        { value: "forest", label: "松绿" },
        { value: "ocean", label: "海蓝" },
        { value: "violet", label: "鸢紫" },
        { value: "amber", label: "琥珀" },
        { value: "rose", label: "蔷薇" },
        { value: "custom", label: "自定义" },
      ],
      revision: `rev:${revision}`,
      editable: true,
      apply_mode: "immediate",
    },
  ];
}

beforeEach(() => {
  remotePrefs = { theme: "light", colorTheme: "mono", customColor: "#2563eb" };
  revision = 0;
  vi.mocked(readNativeSettings).mockImplementation(async () => mockControls());
  vi.mocked(applyNativeSetting).mockImplementation(async (key, value) => {
    if (key === "appearance.theme" && typeof value === "string") {
      remotePrefs = { ...remotePrefs, theme: value };
    } else if (key === "appearance.color_theme" && typeof value === "string") {
      if (/^#[\da-f]{6}$/i.test(value)) {
        remotePrefs = { ...remotePrefs, colorTheme: "custom", customColor: value.toLowerCase() };
      } else {
        remotePrefs = { ...remotePrefs, colorTheme: value };
      }
    }
    revision += 1;
    return { key: "ui.preferences", value: { ...remotePrefs }, updated_at: String(revision) };
  });
});

afterEach(() => {
  document.documentElement.classList.remove("dark");
  delete document.documentElement.dataset.colorMode;
  delete document.documentElement.dataset.themeMode;
  vi.clearAllMocks();
});

describe("NativeSettingsPanel color theme picker", () => {
  it("renders preset color themes, displays AI suggestion, and applies selected preset immediately", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <NativeSettingsPanel
        workspaceId="ws-1"
        keys={["appearance.theme", "appearance.color_theme"]}
        suggestions={{ "appearance.theme": "dark", "appearance.color_theme": "ocean" }}
      />,
    );
    expect(await screen.findByText("AI 建议：深色（未自动应用）")).toBeInTheDocument();
    expect(screen.getByText("AI 建议：海蓝（未自动应用）")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "松绿" }));
    await waitFor(() => expect(applyNativeSetting).toHaveBeenCalledWith("appearance.color_theme", "forest", "rev:0"));
    expect(document.documentElement.dataset.colorMode).toBe("forest");
    expect(readLocalAppearance().colorTheme).toBe("forest");
  });

  it("validates custom hex color and applies custom theme color", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <NativeSettingsPanel
        workspaceId="ws-1"
        keys={["appearance.color_theme"]}
        suggestions={{ "appearance.color_theme": "#ff6600" }}
      />,
    );
    expect(await screen.findByText("AI 建议：自定义（#ff6600）（未自动应用）")).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "自定义主题色 HEX" });
    fireEvent.change(input, { target: { value: "#bad" } });
    await user.click(screen.getByRole("button", { name: "应用颜色" }));
    expect(screen.getByRole("alert")).toHaveTextContent("六位十六进制");
    expect(applyNativeSetting).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "#FF6600" } });
    await user.click(screen.getByRole("button", { name: "应用颜色" }));
    await waitFor(() => expect(applyNativeSetting).toHaveBeenCalledWith("appearance.color_theme", "#ff6600", "rev:0"));
    expect(document.documentElement.dataset.colorMode).toBe("custom");
    expect(readLocalAppearance()).toMatchObject({ colorTheme: "custom", customColor: "#ff6600" });
  });
});
