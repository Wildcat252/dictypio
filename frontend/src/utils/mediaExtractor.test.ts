import { describe, expect, it } from 'vitest'
import {
  classifyDroppedFiles,
  formatFileSize,
  isAudioOnlyFile,
  isSubtitleFile,
  isVideoFile,
  stripFileExtension,
} from './mediaExtractor'

function makeFile(name: string, type = ''): File {
  return new File(['x'], name, { type })
}

describe('mediaExtractor file helpers', () => {
  it('classifies video, audio, and subtitle files dropped together', () => {
    const mp4 = makeFile('lecture.mp4', 'video/mp4')
    const srt = makeFile('lecture.en.srt', 'text/plain')
    const pdf = makeFile('notes.pdf', 'application/pdf')

    const res = classifyDroppedFiles([mp4, srt, pdf])
    expect(res.mediaFile).toBe(mp4)
    expect(res.subtitleFile).toBe(srt)
    expect(res.rejected).toEqual(['notes.pdf'])
  })

  it('distinguishes audio-only files from video files', () => {
    expect(isAudioOnlyFile(makeFile('clip.m4a', 'audio/mp4'))).toBe(true)
    expect(isVideoFile(makeFile('clip.m4a', 'audio/mp4'))).toBe(false)

    expect(isVideoFile(makeFile('clip.mp4', 'video/mp4'))).toBe(true)
    expect(isAudioOnlyFile(makeFile('clip.mp4', 'video/mp4'))).toBe(false)

    expect(isAudioOnlyFile(makeFile('clip.webm', 'audio/webm'))).toBe(true)
    expect(isVideoFile(makeFile('clip.webm', 'video/webm'))).toBe(true)

    expect(isSubtitleFile(makeFile('subs.vtt'))).toBe(true)
    expect(isSubtitleFile(makeFile('subs.json3'))).toBe(true)
  })

  it('formats file names and sizes cleanly', () => {
    expect(stripFileExtension('My Video.final.mp4')).toBe('My Video.final')
    expect(stripFileExtension('plain')).toBe('plain')
    expect(formatFileSize(512)).toBe('512 B')
    expect(formatFileSize(1536)).toBe('1.5 KB')
    expect(formatFileSize(5 * 1024 * 1024)).toBe('5.0 MB')
  })
})
