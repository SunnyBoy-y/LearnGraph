import type { ReactNode } from "react";

export type ContextTargetKind = "project" | "session" | "file" | "artifact" | "node" | "magic-card" | "workspace-tab" | "file-preview";

export type MenuAction = {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  destructive?: boolean;
} & ({ run: () => void; children?: never } | { children: MenuAction[]; run?: never });

export type ContextTarget = {
  kind: ContextTargetKind;
  id: string;
  title: string;
  description?: string;
  actions: () => MenuAction[];
};

// Feature resolvers own permissions, selection and business callbacks. Resolve
// them on invocation so different entry points never maintain separate lists.
export const ActionRegistry = {
  resolve(target: ContextTarget): MenuAction[] {
    return target.actions();
  },
};
