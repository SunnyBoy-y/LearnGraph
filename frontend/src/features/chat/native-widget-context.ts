import { createContext } from "react";
import type { GenerationConfigRowsProps } from "@/components/chat/generation-config/generation-config-menu";

export const NativeModelSettingsContext = createContext<GenerationConfigRowsProps | null>(null);
