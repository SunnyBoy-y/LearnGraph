import {
  motionDuration,
  prefersReducedMotion,
  useReducedMotionPreference,
} from "./motion-preferences";

export { motionDuration, prefersReducedMotion, useReducedMotionPreference };
export const usePrefersReducedMotion = useReducedMotionPreference;

export const MOTION_DURATION_MS = {
  instant: 0,
  micro: 70,
  control: 100,
  fast: 120,
  menu: 150,
  normal: 180,
  card: 200,
  panel: 240,
  dialog: 260,
  layout: 320,
} as const;

export const MOTION_EASE = {
  enter: [0.16, 1, 0.3, 1] as const,
  exit: [0.4, 0, 1, 1] as const,
  standard: [0.4, 0, 0.2, 1] as const,
} as const;

/** Critically-damped spring for interruptible layout & tab indicator motion. */
export const MOTION_SPRING_TAB = {
  type: "spring" as const,
  stiffness: 520,
  damping: 38,
  mass: 0.85,
};

export const MOTION_SPRING_PANEL = {
  type: "spring" as const,
  stiffness: 420,
  damping: 36,
  mass: 0.9,
};

export function getMotionDurationMs(ms: number): number {
  return motionDuration(ms);
}

export function getMotionDurationSec(ms: number): number {
  return motionDuration(ms) / 1000;
}
