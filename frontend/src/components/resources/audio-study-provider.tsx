import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { AudioStudyContext, initialAudioStudyState, type AudioStudyHandler, type AudioStudyState } from "./audio-study-context";

export function AudioStudyProvider({ children }: { children: ReactNode }) {
  const handler = useRef<AudioStudyHandler | null>(null);
  const [state, setState] = useState(initialAudioStudyState);
  const register = useCallback((next: AudioStudyHandler) => {
    handler.current = next;
    return () => {
      if (handler.current === next) { handler.current = null; setState(initialAudioStudyState); }
    };
  }, []);
  const publish = useCallback((next: AudioStudyState) => {
    setState(current => (Object.keys(initialAudioStudyState) as Array<keyof AudioStudyState>).every(key => Object.is(current[key], next[key])) ? current : next);
  }, []);
  const request = useCallback<AudioStudyHandler>(command => handler.current?.(command) ?? false, []);
  const value = useMemo(() => ({ state, register, publish, request }), [state, register, publish, request]);
  return <AudioStudyContext.Provider value={value}>{children}</AudioStudyContext.Provider>;
}
