import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getMotionDurationMs,
  getMotionDurationSec,
  MOTION_DURATION_MS,
  MOTION_EASE,
  MOTION_SPRING_PANEL,
  MOTION_SPRING_TAB,
  prefersReducedMotion,
} from "./motion";

describe("motion design system helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exposes aligned productive motion durations and easings", () => {
    expect(MOTION_DURATION_MS.instant).toBe(0);
    expect(MOTION_DURATION_MS.micro).toBe(70);
    expect(MOTION_DURATION_MS.control).toBe(100);
    expect(MOTION_DURATION_MS.fast).toBe(120);
    expect(MOTION_DURATION_MS.menu).toBe(150);
    expect(MOTION_DURATION_MS.normal).toBe(180);
    expect(MOTION_DURATION_MS.card).toBe(200);
    expect(MOTION_DURATION_MS.panel).toBe(240);
    expect(MOTION_DURATION_MS.dialog).toBe(260);
    expect(MOTION_DURATION_MS.layout).toBe(320);

    expect(MOTION_EASE.enter).toEqual([0.16, 1, 0.3, 1]);
    expect(MOTION_EASE.exit).toEqual([0.4, 0, 1, 1]);
    expect(MOTION_EASE.standard).toEqual([0.4, 0, 0.2, 1]);

    expect(MOTION_SPRING_TAB.type).toBe("spring");
    expect(MOTION_SPRING_PANEL.type).toBe("spring");
  });

  it("returns 0ms/0s when prefers-reduced-motion: reduce matches", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );

    expect(prefersReducedMotion()).toBe(true);
    expect(getMotionDurationMs(MOTION_DURATION_MS.panel)).toBe(0);
    expect(getMotionDurationSec(MOTION_DURATION_MS.panel)).toBe(0);
  });

  it("returns configured ms/s when reduced motion is not active", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );

    expect(prefersReducedMotion()).toBe(false);
    expect(getMotionDurationMs(MOTION_DURATION_MS.panel)).toBe(240);
    expect(getMotionDurationSec(MOTION_DURATION_MS.panel)).toBe(0.24);
  });
});
