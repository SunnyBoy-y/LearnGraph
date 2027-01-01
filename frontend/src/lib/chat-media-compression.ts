import {
  ADTS, BlobSource, Conversion, FLAC, Input, MATROSKA, MP3, MP4, MPEG_TS, StreamTarget,
  Mp4OutputFormat, OGG, OggOutputFormat, Output, QTFF, Quality, WAVE, WEBM, WebMOutputFormat,
  type StreamTargetChunk,
} from 'mediabunny'
import { isAudioNameOrMime } from './chat-attachment-policy'

// Only parse self-contained files. A playlist must never initiate extra downloads.
const formats = [MP4, QTFF, WEBM, MATROSKA, MPEG_TS, MP3, WAVE, OGG, FLAC, ADTS]
const variable = (bitrate: number) => new Quality({ bitrate, bitrateMode: 'variable' })

export function mediaRates(bytes: number, seconds: number, video: boolean, audio: boolean, margin: number) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400 || (!video && !audio)) throw new Error('Invalid duration')
  const total = Math.floor(bytes * 8 * margin / seconds)
  const sound = audio ? Math.min(192000, video ? Math.max(24000, Math.floor(total / 6)) : total) : 0
  const picture = video ? Math.min(8_000_000, total - sound) : 0
  if ((audio && sound < 16000) || (video && picture < 64000)) throw new Error('Insufficient media budget')
  return { sound, picture }
}

export async function compressChatMedia(file: File, limit: number): Promise<File> {
  if (file.size <= limit) return file
  const input = new Input({ formats, source: new BlobSource(file) })
  try {
    const videos = await input.getVideoTracks()
    const audios = await input.getAudioTracks()
    const video = videos.length === 1
    if (videos.length > 1 || audios.length > 1 || (!video && !isAudioNameOrMime(file.name, file.type))) {
      throw new Error('Cannot preserve all required tracks')
    }
    const seconds = await input.computeDuration()
    const channels = audios.length ? await audios[0].getNumberOfChannels() : 0
    const width = video ? await videos[0].getDisplayWidth() : 0
    const height = video ? await videos[0].getDisplayHeight() : 0
    if (width * height > 40_000_000) throw new Error('Frame exceeds decoder budget')
    for (const margin of [.87, .66]) {
      const { sound, picture } = mediaRates(limit, seconds, video, !!audios.length, margin)
      const edge = picture >= 2000000 ? 1920 : picture >= 700000 ? 1280 : picture >= 240000 ? 854 : 480
      const scale = Math.min(1, edge / Math.max(1, width, height))
      const even = (size: number) => Math.max(2, Math.floor(size * scale / 2) * 2)
      for (const mp4 of [true, false]) {
        let size = 0
        // Allow muxers to patch duration and seek tables without a second full-size buffer.
        let resultBlob = new Blob()
        const target = new StreamTarget(new WritableStream<StreamTargetChunk>({
          write({ data, position }) {
            size = Math.max(size, position + data.byteLength)
            if (size > limit) throw new Error('Output exceeds upload limit')
            const prefix = position <= resultBlob.size ? resultBlob.slice(0, position)
              : new Blob([resultBlob, new Uint8Array(position - resultBlob.size)])
            resultBlob = new Blob([prefix, data, resultBlob.slice(position + data.byteLength)])
          },
        }), { chunked: true, chunkSize: 4 * 1024 * 1024 })
        const format = mp4 ? new Mp4OutputFormat({ fastStart: false })
          : video ? new WebMOutputFormat() : new OggOutputFormat()
        const output = new Output({ format, target })
        const conversion = await Conversion.init({
          input, output, tags: {}, showWarnings: false,
          video: video ? { codec: mp4 ? 'avc' : 'vp9', quality: variable(picture), forceTranscode: true,
            width: even(width), height: even(height), fit: 'contain', allowTransformationMetadata: false } : undefined,
          audio: sound ? { codec: mp4 ? 'aac' : 'opus', quality: variable(sound), forceTranscode: true,
            numberOfChannels: sound < 64000 ? 1 : Math.min(2, channels), sampleRate: 48000 } : undefined,
        })
        if (!conversion.isValid || conversion.discardedTracks.length) continue
        try {
          await conversion.execute()
        } catch {
          if (size > limit) break
          continue
        }
        if (!size || size > limit) break
        const extension = mp4 ? (video ? 'mp4' : 'm4a') : (video ? 'webm' : 'ogg')
        const type = video ? `video/${extension}` : mp4 ? 'audio/mp4' : 'audio/ogg'
        const result = new File([resultBlob], `${file.name.replace(/\.[^.]+$/, '').slice(0, 245)}.${extension}`, { type })
        const check = new Input({ formats, source: new BlobSource(result) })
        try {
          const actual = await check.computeDuration()
          if (Math.abs(actual - seconds) <= .5 && (await check.getVideoTracks()).length === videos.length &&
              (await check.getAudioTracks()).length === audios.length) return result
        } finally {
          check.dispose()
        }
      }
    }
    throw new Error('No complete encoding fits')
  } finally {
    input.dispose()
  }
}
