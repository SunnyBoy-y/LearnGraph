import { KokoroTTS, env } from "@uzen/kokoro-js";
import type { KokoroVoiceId } from "./voice-tts-settings";

const modelId = "onnx-community/Kokoro-82M-v1.1-zh-ONNX";
const voicePath = `https://huggingface.co/${modelId}/resolve/main/voices`;
env.allowLocalModels = false;

let model: KokoroTTS | undefined;
let backend: "webgpu" | "wasm" = "wasm";
let serial = Promise.resolve();

interface Request { id: number; text: string; voice: KokoroVoiceId; speed: number; warmup?: boolean }

function hasAudibleSamples(pcm: unknown): pcm is Float32Array {
  return pcm instanceof Float32Array && pcm.some((sample) => Number.isFinite(sample) && Math.abs(sample) > 0.0001);
}

async function synthesize(request: Request) {
  if (!model) {
    for (const device of ["webgpu", "wasm"] as const) {
      if (device === "webgpu" && !("gpu" in navigator)) continue;
      let candidate: KokoroTTS | undefined;
      try {
        self.postMessage({ id: request.id, status: "loading", backend: device });
        candidate = await KokoroTTS.from_pretrained(modelId, {
          device, dtype: "fp32", voicePath,
          progress_callback: (event) => {
            if (event.status === "progress") self.postMessage({ id: request.id, status: "loading", backend: device, progress: Math.round(event.progress) });
          },
        });
        const audio = await candidate.generate(request.text, request);
        if (!hasAudibleSamples(audio.audio)) throw new Error("No audible audio generated");
        model = candidate;
        backend = device;
        return audio;
      } catch (error) {
        await candidate?.model.dispose().catch(() => undefined);
        if (device === "wasm") throw error;
      }
    }
  }
  return model!.generate(request.text, request);
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  serial = serial.then(async () => {
    try {
      const audio = await synthesize(data);
      if (!hasAudibleSamples(audio.audio)) throw new Error("No audible audio generated");
      if (data.warmup) {
        self.postMessage({ id: data.id, status: "done", backend });
        return;
      }
      const pcm = audio.audio.slice();
      self.postMessage({ id: data.id, status: "done", backend, pcm, sampleRate: audio.sampling_rate }, { transfer: [pcm.buffer] });
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 160) : "";
      self.postMessage({ id: data.id, status: "error", detail });
    }
  });
};
