import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AudioLearningPlayer } from "@/components/resources/audio-learning-player";
import { applyLocale } from "@/lib/i18n";
import { pauseAllPreviews, resumeAllPreviews } from "@/lib/preview-pause-controller";
import "@/index.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.has("dark"));
applyLocale(params.has("en") ? "en-US" : "zh-CN");

function stateLink(key: string) {
  const next = new URLSearchParams(params);
  if (next.has(key)) next.delete(key);
  else next.set(key, "");
  return `?${next}`;
}

// Generated test tones, not an imported recording or copyrighted study material.
function sampleAudio() {
  const sampleRate = 8000;
  const count = sampleRate * 12;
  const buffer = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buffer);
  const tag = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
  };
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, count * 2, true);
  for (let index = 0; index < count; index++) {
    const time = index / sampleRate;
    const envelope = Math.sin(Math.PI * (time % 1)) ** 2;
    const frequency = [220, 330, 440][Math.floor(time / 4)];
    view.setInt16(44 + index * 2, Math.round(Math.sin(time * frequency * 2 * Math.PI) * envelope * 4000), true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

const sample = sampleAudio();

export function Preview() {
  const [file, setFile] = useState<Blob>(sample);
  const [filename, setFilename] = useState("Listening sample - generated tones.wav");
  const [paused, setPaused] = useState(false);
  return (
    <main className="study-preview" data-before={params.has("before")}>
      <style>{`
        .study-preview { min-height: 100dvh; background: var(--background); padding: 20px 16px; color: var(--foreground); }
        .study-preview header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; max-width: 820px; margin: 0 auto 24px; font-size: 13px; }
        .study-preview nav { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; }
        .study-preview nav a, .study-preview nav button { color: var(--muted-foreground); text-decoration: underline; text-underline-offset: 4px; }
        .study-preview input { max-width: 100%; margin: 0 auto 20px; display: block; font-size: 12px; }
        .study-preview[data-before="true"] .audio-learning-player__loop { display: none; }
        .study-preview[data-before="true"] .audio-learning-player__heading > div { max-width: none; }
      `}</style>
      <header>
        <strong>LearnGraph / {params.has("before") ? "Before (reconstructed)" : "After (real component)"}</strong>
        <nav aria-label="Preview state">
          <a href={stateLink("before")}>{params.has("before") ? "After" : "Before"}</a>
          <a href={stateLink("dark")}>{params.has("dark") ? "Light" : "Dark"}</a>
          <a href={stateLink("en")}>{params.has("en") ? "中文" : "English"}</a>
          <button onClick={() => {
            if (paused) resumeAllPreviews();
            else pauseAllPreviews();
            setPaused(!paused);
          }} type="button">{paused ? "Resume previews" : "Pause previews"}</button>
        </nav>
      </header>
      <input aria-label="Local audio" accept="audio/*" onChange={(event) => {
        const next = event.currentTarget.files?.[0];
        if (next) { setFile(next); setFilename(next.name); }
      }} type="file" />
      <AudioLearningPlayer blob={file} filename={filename} />
    </main>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(<Preview />);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
