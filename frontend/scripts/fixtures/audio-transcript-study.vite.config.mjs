import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

// Synthetic local test tones. No source recording or copyrighted exam material.
const rate = 8000;
const samples = rate * 12;
const wave = Buffer.alloc(44 + samples * 2);
wave.write("RIFF", 0);
wave.writeUInt32LE(wave.length - 8, 4);
wave.write("WAVEfmt ", 8);
wave.writeUInt32LE(16, 16);
wave.writeUInt16LE(1, 20);
wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(rate, 24);
wave.writeUInt32LE(rate * 2, 28);
wave.writeUInt16LE(2, 32);
wave.writeUInt16LE(16, 34);
wave.write("data", 36);
wave.writeUInt32LE(samples * 2, 40);
for (let index = 0; index < samples; index++) {
  const time = index / rate;
  wave.writeInt16LE(Math.round(Math.sin(time * 330 * Math.PI * 2) * Math.sin(Math.PI * (time % 1)) ** 2 * 4000), 44 + index * 2);
}

export default defineConfig({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  cacheDir: "node_modules/.vite-audio-transcript-study",
  plugins: [react(), tailwindcss(), {
    name: "synthetic-audio-stream",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!/^\/api\/v1\/files\/(?:audio-study|audio-second)\/stream\?/.test(req.url ?? "")) return next();
        const match = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        const start = match ? Number(match[1]) : 0;
        const end = match?.[2] ? Math.min(Number(match[2]), wave.length - 1) : wave.length - 1;
        if (start > end || start >= wave.length) {
          res.writeHead(416, { "Content-Range": `bytes */${wave.length}` });
          return res.end();
        }
        res.writeHead(match ? 206 : 200, {
          "Content-Type": "audio/wav",
          "Content-Length": end - start + 1,
          "Accept-Ranges": "bytes",
          ...(match ? { "Content-Range": `bytes ${start}-${end}/${wave.length}` } : {}),
        });
        res.end(req.method === "HEAD" ? undefined : wave.subarray(start, end + 1));
      });
    },
  }],
  resolve: { alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) } },
  optimizeDeps: { entries: ["scripts/fixtures/audio-transcript-study.html"] },
  server: { host: "127.0.0.1", port: 5339, strictPort: true, hmr: false },
});
