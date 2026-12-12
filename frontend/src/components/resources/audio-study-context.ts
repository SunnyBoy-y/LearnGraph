import { createContext, useContext } from "react";

export interface AudioSegmentCommand { start: number; end: number; action: "locate" | "repeat" | "stop-repeat"; ownerId?: string }
export interface AudioStudyState {
  ready: boolean;
  duration: number;
  currentTime: number;
  suspended: boolean;
  loopStart: number | null;
  loopEnd: number | null;
  loopEnabled: boolean;
}
export const initialAudioStudyState: AudioStudyState = { ready: false, duration: 0, currentTime: 0, suspended: false, loopStart: null, loopEnd: null, loopEnabled: false };
export type AudioStudyHandler = (command: AudioSegmentCommand) => boolean;
export interface AudioStudyContextValue {
  state: Readonly<AudioStudyState>;
  register: (handler: AudioStudyHandler) => () => void;
  publish: (state: AudioStudyState) => void;
  request: AudioStudyHandler;
}
export const AudioStudyContext = createContext<AudioStudyContextValue | null>(null);
export function useAudioStudy() { return useContext(AudioStudyContext); }
