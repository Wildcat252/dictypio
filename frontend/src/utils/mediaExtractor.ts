import { api } from '../api'

const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.json3', '.srv1', '.ttml', '.ass', '.ssa'])
const AUDIO_EXTS = new Set(['.m4a', '.mp3', '.ogg', '.opus', '.wav', '.aac'])
const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi'])

// Keep every single HTTP request well under Cloud Run's 32 MiB HTTP/1 cap.
const SINGLE_UPLOAD_MAX_BYTES = 20 * 1024 * 1024
const CHUNK_SIZE_BYTES = 8 * 1024 * 1024

// Single-threaded UMD core runs inside a classic Blob Web Worker: no
// SharedArrayBuffer / COOP-COEP headers needed (so Google Sign-In popups keep
// working) and no Vite module-worker CORS issues.
const FFMPEG_CORE_CDNS = [
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd',
  'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd',
]

export function getFileExtension(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx).toLowerCase() : ''
}

export function stripFileExtension(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx > 0 ? name.slice(0, idx) : name
}

export function isSubtitleFile(file: Pick<File, 'name'>): boolean {
  return SUBTITLE_EXTS.has(getFileExtension(file.name))
}

export function isAudioOnlyFile(file: Pick<File, 'name' | 'type'>): boolean {
  const ext = getFileExtension(file.name)
  if (AUDIO_EXTS.has(ext)) return true
  if (ext === '.webm' && file.type.startsWith('audio/')) return true
  return false
}

export function isVideoFile(file: Pick<File, 'name' | 'type'>): boolean {
  const ext = getFileExtension(file.name)
  if (VIDEO_EXTS.has(ext)) return !isAudioOnlyFile(file)
  return file.type.startsWith('video/')
}

export function isSupportedMediaFile(file: Pick<File, 'name' | 'type'>): boolean {
  return isAudioOnlyFile(file) || isVideoFile(file)
}

export function classifyDroppedFiles(files: FileList | File[]): {
  mediaFile: File | null
  subtitleFile: File | null
  rejected: string[]
} {
  let mediaFile: File | null = null
  let subtitleFile: File | null = null
  const rejected: string[] = []

  for (const file of Array.from(files)) {
    if (isSubtitleFile(file)) {
      subtitleFile = file
    } else if (isSupportedMediaFile(file)) {
      mediaFile = file
    } else {
      rejected.push(file.name)
    }
  }
  return { mediaFile, subtitleFile, rejected }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function fetchAsBlobURL(url: string, mimeType: string): Promise<string> {
  const resp = await fetch(url)
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`)
  }
  const buf = await resp.arrayBuffer()
  return URL.createObjectURL(new Blob([buf], { type: mimeType }))
}

// Self-contained classic Web Worker driving @ffmpeg/core@0.12.6 UMD directly.
const FFMPEG_WORKER_SOURCE = `
let core = null;

self.onmessage = async ({ data: { id, type, data } }) => {
  try {
    if (type === 'LOAD') {
      if (!core) {
        importScripts(data.coreURL);
        if (typeof self.createFFmpegCore !== 'function') {
          throw new Error('createFFmpegCore was not found after loading core script');
        }
        core = await self.createFFmpegCore({
          mainScriptUrlOrBlob: data.coreURL + '#' + btoa(JSON.stringify({ wasmURL: data.wasmURL })),
        });
        core.setProgress((p) => {
          self.postMessage({ type: 'PROGRESS', data: p });
        });
      }
      self.postMessage({ id, type: 'OK', data: true });
      return;
    }
    if (!core) throw new Error('FFmpeg core is not loaded');
    if (type === 'WRITE') {
      core.FS.writeFile(data.path, data.bytes);
      self.postMessage({ id, type: 'OK', data: true });
    } else if (type === 'EXEC') {
      core.setTimeout(-1);
      core.exec(...data.args);
      const ret = core.ret;
      core.reset();
      self.postMessage({ id, type: 'OK', data: ret });
    } else if (type === 'READ') {
      const bytes = core.FS.readFile(data.path);
      self.postMessage({ id, type: 'OK', data: bytes }, [bytes.buffer]);
    } else if (type === 'DELETE') {
      try { core.FS.unlink(data.path); } catch (_) {}
      self.postMessage({ id, type: 'OK', data: true });
    } else {
      throw new Error('Unknown worker message: ' + type);
    }
  } catch (err) {
    self.postMessage({ id, type: 'ERROR', error: err && err.message ? err.message : String(err) });
  }
};
`

interface WorkerPending {
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
}

class BrowserFFmpeg {
  private worker: Worker
  private nextId = 1
  private pending = new Map<number, WorkerPending>()
  private progressListener: ((progress: number) => void) | null = null

  constructor() {
    const workerBlob = new Blob([FFMPEG_WORKER_SOURCE], { type: 'text/javascript' })
    const workerURL = URL.createObjectURL(workerBlob)
    this.worker = new Worker(workerURL)
    URL.revokeObjectURL(workerURL)

    this.worker.onmessage = (evt: MessageEvent) => {
      const msg = evt.data
      if (msg?.type === 'PROGRESS') {
        const p = msg.data?.progress
        if (typeof p === 'number' && this.progressListener) {
          this.progressListener(p)
        }
        return
      }
      const entry = this.pending.get(msg?.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (msg.type === 'ERROR') {
        entry.reject(new Error(msg.error || 'FFmpeg worker error'))
      } else {
        entry.resolve(msg.data)
      }
    }

    this.worker.onerror = (evt) => {
      const err = new Error(evt.message || 'FFmpeg worker crashed')
      for (const entry of this.pending.values()) entry.reject(err)
      this.pending.clear()
    }
  }

  private call<T>(type: string, data: unknown, transfer?: Transferable[]): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      })
      if (transfer) {
        this.worker.postMessage({ id, type, data }, transfer)
      } else {
        this.worker.postMessage({ id, type, data })
      }
    })
  }

  setProgressListener(fn: ((progress: number) => void) | null) {
    this.progressListener = fn
  }

  load(coreURL: string, wasmURL: string): Promise<boolean> {
    return this.call<boolean>('LOAD', { coreURL, wasmURL })
  }

  writeFile(path: string, bytes: Uint8Array): Promise<boolean> {
    return this.call<boolean>('WRITE', { path, bytes }, [bytes.buffer])
  }

  exec(args: string[]): Promise<number> {
    return this.call<number>('EXEC', { args })
  }

  readFile(path: string): Promise<Uint8Array> {
    return this.call<Uint8Array>('READ', { path })
  }

  deleteFile(path: string): Promise<boolean> {
    return this.call<boolean>('DELETE', { path })
  }

  terminate() {
    this.worker.terminate()
  }
}

let ffmpegInstance: BrowserFFmpeg | null = null
let ffmpegLoading: Promise<BrowserFFmpeg> | null = null

async function getFFmpeg(onStatus?: (stage: string, percent?: number) => void): Promise<BrowserFFmpeg> {
  if (ffmpegInstance) return ffmpegInstance
  if (ffmpegLoading) return ffmpegLoading

  ffmpegLoading = (async () => {
    onStatus?.('Loading browser audio extractor...', 5)
    let lastErr: unknown = null
    for (const baseURL of FFMPEG_CORE_CDNS) {
      let instance: BrowserFFmpeg | null = null
      try {
        const [coreURL, wasmURL] = await Promise.all([
          fetchAsBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
          fetchAsBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm'),
        ])
        instance = new BrowserFFmpeg()
        await instance.load(coreURL, wasmURL)
        ffmpegInstance = instance
        return instance
      } catch (err) {
        instance?.terminate()
        lastErr = err
      }
    }
    ffmpegLoading = null
    throw new Error(
      `Could not load the browser audio extractor. Try uploading an audio file (.m4a/.mp3) directly. (${String(lastErr)})`
    )
  })()

  return ffmpegLoading
}

export interface ExtractedMedia {
  audioFile: File
  embeddedSubtitles: File | null
}

/**
 * Strip video right in the browser so only the audio track (and any embedded
 * subtitle track) is ever sent to the server. Audio-only files pass through
 * untouched without loading FFmpeg WASM.
 */
export async function extractAudioAndSubtitles(
  file: File,
  onStatus?: (stage: string, percent?: number) => void
): Promise<ExtractedMedia> {
  if (isAudioOnlyFile(file)) {
    return { audioFile: file, embeddedSubtitles: null }
  }

  const ffmpeg = await getFFmpeg(onStatus)
  const ext = getFileExtension(file.name) || '.mp4'
  const stem = stripFileExtension(file.name) || 'lesson'
  const inputName = `input${ext}`
  const subName = 'embedded.vtt'
  const outM4a = 'output.m4a'
  const outWebm = 'output.webm'

  ffmpeg.setProgressListener((progress) => {
    if (Number.isFinite(progress) && progress >= 0 && progress <= 1) {
      onStatus?.('Extracting audio from video...', Math.round(15 + progress * 75))
    }
  })

  try {
    onStatus?.('Reading video file...', 10)
    const inputBytes = new Uint8Array(await file.arrayBuffer())
    await ffmpeg.writeFile(inputName, inputBytes)

    // 1. Try pulling an embedded subtitle track (fast; absent in most MP4s).
    let embeddedSubtitles: File | null = null
    try {
      const subExit = await ffmpeg.exec(['-i', inputName, '-map', '0:s:0', '-f', 'webvtt', subName])
      if (subExit === 0) {
        const subData = await ffmpeg.readFile(subName)
        if (subData.byteLength > 0) {
          const text = new TextDecoder('utf-8').decode(subData)
          if (text.trim()) {
            embeddedSubtitles = new File([text], `${stem}.vtt`, { type: 'text/vtt' })
          }
        }
      }
    } catch {
      // No embedded subtitles; caller will use the user-provided subtitle file.
    }

    // 2. Extract audio track only (-vn), preferring instant lossless remux over re-encoding.
    onStatus?.('Extracting audio from video...', 20)
    let audioFile: File | null = null

    const tryRemuxM4a = await ffmpeg.exec([
      '-i', inputName, '-vn', '-c:a', 'copy', '-movflags', '+faststart', outM4a,
    ])
    if (tryRemuxM4a === 0) {
      try {
        const data = await ffmpeg.readFile(outM4a)
        if (data.byteLength > 0) {
          const copy = new Uint8Array(data.byteLength)
          copy.set(data)
          audioFile = new File([copy], `${stem}.m4a`, { type: 'audio/mp4' })
        }
      } catch {
        // Fall through to next strategy
      }
    }

    if (!audioFile && (ext === '.webm' || ext === '.mkv')) {
      const tryRemuxWebm = await ffmpeg.exec(['-i', inputName, '-vn', '-c:a', 'copy', outWebm])
      if (tryRemuxWebm === 0) {
        try {
          const data = await ffmpeg.readFile(outWebm)
          if (data.byteLength > 0) {
            const copy = new Uint8Array(data.byteLength)
            copy.set(data)
            audioFile = new File([copy], `${stem}.webm`, { type: 'audio/webm' })
          }
        } catch {
          // Fall through to AAC encode
        }
      }
    }

    if (!audioFile) {
      onStatus?.('Converting audio track to M4A...', 25)
      const encodeExit = await ffmpeg.exec([
        '-i', inputName, '-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outM4a,
      ])
      if (encodeExit === 0) {
        const data = await ffmpeg.readFile(outM4a)
        if (data.byteLength > 0) {
          const copy = new Uint8Array(data.byteLength)
          copy.set(data)
          audioFile = new File([copy], `${stem}.m4a`, { type: 'audio/mp4' })
        }
      }
    }

    if (!audioFile) {
      throw new Error('Could not extract an audio track from this video file.')
    }

    onStatus?.('Audio extracted', 95)
    return { audioFile, embeddedSubtitles }
  } finally {
    ffmpeg.setProgressListener(null)
    await ffmpeg.deleteFile(inputName)
    await ffmpeg.deleteFile(subName)
    await ffmpeg.deleteFile(outM4a)
    await ffmpeg.deleteFile(outWebm)
  }
}

function generateUploadId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 14)}`
}

export interface UploadLessonResult {
  video_id: number
  title: string
  duration: number
  sentence_count: number
  message: string
}

/**
 * Upload extracted audio + subtitles to the backend.
 * Uses a single multipart POST for files <= 20 MiB and automatically switches
 * to 8 MiB chunks for longer audio so Cloud Run's 32 MiB limit is never hit.
 */
export async function uploadAudioLesson(params: {
  audioFile: File
  subtitleFile: File
  title: string
  onStatus?: (stage: string, percent?: number) => void
}): Promise<UploadLessonResult> {
  const { audioFile, subtitleFile, title, onStatus } = params

  if (audioFile.size <= SINGLE_UPLOAD_MAX_BYTES) {
    const form = new FormData()
    form.append('audio', audioFile, audioFile.name)
    form.append('subtitles', subtitleFile, subtitleFile.name)
    form.append('title', title)

    onStatus?.('Uploading audio & subtitles...', 10)
    const res = await api.post<UploadLessonResult>('/api/youtube/upload', form, {
      onUploadProgress: (evt) => {
        if (evt.total && evt.total > 0) {
          const pct = Math.min(95, Math.round((evt.loaded / evt.total) * 90))
          onStatus?.(pct >= 90 ? 'Saving lesson on server...' : 'Uploading audio & subtitles...', pct)
        }
      },
    })
    return res.data
  }

  const uploadId = generateUploadId()
  const totalChunks = Math.ceil(audioFile.size / CHUNK_SIZE_BYTES)
  for (let i = 0; i < totalChunks; i++) {
    const start = i * CHUNK_SIZE_BYTES
    const end = Math.min(audioFile.size, start + CHUNK_SIZE_BYTES)
    const slice = audioFile.slice(start, end)
    const chunkForm = new FormData()
    chunkForm.append('upload_id', uploadId)
    chunkForm.append('chunk_index', String(i))
    chunkForm.append('chunk', slice, `chunk-${i}`)

    const pct = Math.round(((i + 0.5) / totalChunks) * 85)
    onStatus?.(`Uploading audio (${i + 1}/${totalChunks})...`, pct)
    await api.post('/api/youtube/upload/chunk', chunkForm)
  }

  onStatus?.('Saving lesson on server...', 92)
  const completeForm = new FormData()
  completeForm.append('upload_id', uploadId)
  completeForm.append('filename', audioFile.name)
  completeForm.append('title', title)
  completeForm.append('subtitles', subtitleFile, subtitleFile.name)
  const res = await api.post<UploadLessonResult>('/api/youtube/upload/complete', completeForm)
  return res.data
}
