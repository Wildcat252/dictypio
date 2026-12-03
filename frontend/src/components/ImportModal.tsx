import { useState, useEffect, useRef } from 'react'
import { api, apiErrorMessage } from '../api'
import {
  classifyDroppedFiles,
  extractAudioAndSubtitles,
  formatFileSize,
  isVideoFile,
  stripFileExtension,
  uploadAudioLesson,
} from '../utils/mediaExtractor'

interface Playlist {
  id: number
  name: string
  created_at: string
  video_count: number
}

interface ImportModalProps {
  isOpen: boolean
  onClose: () => void
  onImport: (payload: {
    playlistId: number
    url?: string
    title?: string
    text?: string
    uploadedVideoId?: number
  }) => void
  defaultPlaylistId?: number | null
}

export default function ImportModal({ isOpen, onClose, onImport, defaultPlaylistId }: ImportModalProps) {
  const [importType, setImportType] = useState<'youtube' | 'upload' | 'text'>('youtube')
  const [youtubeUrl, setYoutubeUrl] = useState('')
  const [textTitle, setTextTitle] = useState('')
  const [textContent, setTextContent] = useState('')
  const [uploadTitle, setUploadTitle] = useState('')
  const [mediaFile, setMediaFile] = useState<File | null>(null)
  const [subtitleFile, setSubtitleFile] = useState<File | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const [uploadStage, setUploadStage] = useState('')
  const [uploadPercent, setUploadPercent] = useState<number | undefined>(undefined)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const progressBannerRef = useRef<HTMLDivElement | null>(null)
  const errorBannerRef = useRef<HTMLDivElement | null>(null)
  const [playlists, setPlaylists] = useState<Playlist[]>([])
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<number | null>(null)
  const [newPlaylistName, setNewPlaylistName] = useState('')
  const [isCreatingPlaylist, setIsCreatingPlaylist] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (isOpen) {
      fetchPlaylists()
      setYoutubeUrl('')
      setTextTitle('')
      setTextContent('')
      setUploadTitle('')
      setMediaFile(null)
      setSubtitleFile(null)
      setIsDragging(false)
      setIsUploading(false)
      setUploadStage('')
      setUploadPercent(undefined)
      setImportType('youtube')
      setSelectedPlaylistId(defaultPlaylistId || null)
      setNewPlaylistName('')
      setError(null)
    }
  }, [isOpen, defaultPlaylistId])

  // Keep progress/error feedback visible inside the scrollable modal card.
  useEffect(() => {
    if (isUploading) {
      progressBannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [isUploading])

  useEffect(() => {
    if (error) {
      errorBannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [error])

  const fetchPlaylists = async () => {
    try {
      const response = await api.get('/api/playlists')
      setPlaylists(response.data)
      if (response.data.length > 0 && !selectedPlaylistId) {
        setSelectedPlaylistId(defaultPlaylistId || response.data[0].id)
      }
    } catch (err) {
      console.error('Error fetching playlists:', err)
    }
  }

  const handleCreatePlaylist = async () => {
    if (!newPlaylistName.trim()) {
      setError('Please enter a playlist name')
      return
    }

    setIsCreatingPlaylist(true)
    setError(null)

    try {
      const response = await api.post('/api/playlists', {
        name: newPlaylistName.trim()
      })
      await fetchPlaylists()
      setSelectedPlaylistId(response.data.id)
      setNewPlaylistName('')
      setIsCreatingPlaylist(false)
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Failed to create playlist'))
      setIsCreatingPlaylist(false)
    }
  }

  const handleFilesSelected = (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return
    const { mediaFile: pickedMedia, subtitleFile: pickedSub, rejected } = classifyDroppedFiles(files)
    if (pickedMedia) {
      setMediaFile(pickedMedia)
      if (!uploadTitle.trim()) {
        setUploadTitle(stripFileExtension(pickedMedia.name).slice(0, 200))
      }
    }
    if (pickedSub) {
      setSubtitleFile(pickedSub)
    }
    if (rejected.length > 0) {
      setError(
        `Unsupported file: ${rejected.join(', ')}. Drop a video/audio file (.mp4, .mkv, .webm, .m4a, .mp3) and/or a subtitle file (.srt, .vtt, .json3).`
      )
    } else {
      setError(null)
    }
  }

  const handleImport = async () => {
    if (!selectedPlaylistId) {
      setError('Please select or create a playlist')
      return
    }

    if (importType === 'youtube') {
      if (!youtubeUrl.trim()) {
        setError('Please enter a YouTube URL')
        return
      }
      setError(null)
      onImport({ url: youtubeUrl.trim(), playlistId: selectedPlaylistId })
      onClose()
      return
    }

    if (importType === 'text') {
      if (!textTitle.trim()) {
        setError('Please enter a title')
        return
      }
      if (!textContent.trim()) {
        setError('Please enter paragraph content')
        return
      }
      setError(null)
      onImport({
        title: textTitle.trim(),
        text: textContent.trim(),
        playlistId: selectedPlaylistId
      })
      onClose()
      return
    }

    // Upload File (extract audio & embedded subtitles right in the browser)
    if (!mediaFile) {
      setError('Please drop or select a video or audio file')
      return
    }
    if (!isVideoFile(mediaFile) && !subtitleFile) {
      setError('Audio files need a subtitle file (.srt, .vtt, or .json3). Drop one alongside the audio.')
      return
    }

    setIsUploading(true)
    setError(null)
    setUploadStage(isVideoFile(mediaFile) ? 'Preparing audio extractor...' : 'Uploading audio & subtitles...')
    setUploadPercent(0)

    try {
      const { audioFile, embeddedSubtitles } = await extractAudioAndSubtitles(mediaFile, (stage, pct) => {
        setUploadStage(stage)
        setUploadPercent(pct)
      })

      const finalSubtitles = subtitleFile || embeddedSubtitles
      if (!finalSubtitles) {
        setError(
          'No embedded subtitles found in this video. Please also drop a .srt, .vtt, or .json3 subtitle file.'
        )
        setIsUploading(false)
        return
      }

      const finalTitle = uploadTitle.trim() || stripFileExtension(mediaFile.name) || 'Uploaded Lesson'
      const result = await uploadAudioLesson({
        audioFile,
        subtitleFile: finalSubtitles,
        title: finalTitle,
        onStatus: (stage, pct) => {
          setUploadStage(stage)
          setUploadPercent(pct)
        },
      })

      setIsUploading(false)
      onImport({ playlistId: selectedPlaylistId, uploadedVideoId: result.video_id })
      onClose()
    } catch (err: unknown) {
      const msg =
        err instanceof Error && !(err as { response?: unknown }).response
          ? err.message
          : apiErrorMessage(err, 'Failed to process uploaded file')
      setError(msg)
      setIsUploading(false)
    }
  }

  if (!isOpen) return null

  return (
    // Phones: cover exactly the visible area (above the keyboard), so the
    // sheet sits on top of the keyboard instead of behind it.
    <div className="fixed inset-x-0 top-[var(--vvt,0px)] h-[var(--vvh,100dvh)] md:inset-0 md:h-auto bg-black/70 backdrop-blur-sm flex items-end md:items-center justify-center z-50 p-0 md:p-4 pt-safe">
      <div className="bg-abyss-900/95 backdrop-blur-xl rounded-2xl border border-cyan-500/30 shadow-[0_0_60px_rgb(var(--abyss-950)/0.55),0_0_25px_rgb(var(--ocean-cyan)/calc(0.2*var(--glow-alpha)))] max-w-md w-full max-h-[calc(var(--vvh,100dvh)*0.9)] md:max-h-[90vh] overflow-y-auto text-slate-100 max-md:rounded-b-none max-md:border-b-0 pb-safe">
        <div className="p-5 md:p-6">
          {/* Header */}
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-xl font-bold bg-gradient-to-r from-cyan-300 via-teal-200 to-sky-300 bg-clip-text text-transparent">Import Lesson</h2>
            <button
              type="button"
              onClick={onClose}
              disabled={isUploading}
              aria-label="Close"
              className="tap flex items-center justify-center p-1.5 rounded-lg text-slate-400 hover:bg-abyss-800 hover:text-cyan-300 border border-transparent hover:border-cyan-500/30 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <>
            {/* Import Type Tabs */}
            <div className="flex border-b border-cyan-500/20 mb-6">
              <button
                type="button"
                disabled={isUploading}
                className={`flex-1 pb-2.5 text-center font-semibold text-sm transition-all ${
                  importType === 'youtube'
                    ? 'border-b-2 border-cyan-400 text-cyan-300 drop-shadow-[0_0_8px_rgb(var(--cyan-400)/calc(0.5*var(--glow-alpha)))]'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                onClick={() => {
                  setImportType('youtube')
                  setError(null)
                }}
              >
                YouTube
              </button>
              <button
                type="button"
                disabled={isUploading}
                className={`flex-1 pb-2.5 text-center font-semibold text-sm transition-all ${
                  importType === 'upload'
                    ? 'border-b-2 border-cyan-400 text-cyan-300 drop-shadow-[0_0_8px_rgb(var(--cyan-400)/calc(0.5*var(--glow-alpha)))]'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                onClick={() => {
                  setImportType('upload')
                  setError(null)
                }}
              >
                Upload File
              </button>
              <button
                type="button"
                disabled={isUploading}
                className={`flex-1 pb-2.5 text-center font-semibold text-sm transition-all ${
                  importType === 'text'
                    ? 'border-b-2 border-cyan-400 text-cyan-300 drop-shadow-[0_0_8px_rgb(var(--cyan-400)/calc(0.5*var(--glow-alpha)))]'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                onClick={() => {
                  setImportType('text')
                  setError(null)
                }}
              >
                Custom Text
              </button>
            </div>

            {/* YouTube URL Input */}
            {importType === 'youtube' ? (
              <div className="mb-6">
                <label htmlFor="youtube-url" className="block text-sm font-semibold text-cyan-300 mb-2">
                  YouTube URL
                </label>
                <input
                  id="youtube-url"
                  type="text"
                  value={youtubeUrl}
                  onChange={(e) => setYoutubeUrl(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=..."
                  className="w-full px-4 py-2.5 bg-abyss-800/90 border-2 border-cyan-500/30 text-slate-100 placeholder:text-slate-500 rounded-xl focus:outline-none focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/40 transition-all"
                />
              </div>
            ) : importType === 'upload' ? (
              <div className="mb-6 space-y-4">
                {/* Drag & Drop Zone */}
                <div
                  onDragOver={(e) => {
                    e.preventDefault()
                    if (!isUploading) setIsDragging(true)
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault()
                    setIsDragging(false)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    setIsDragging(false)
                    if (!isUploading) handleFilesSelected(e.dataTransfer.files)
                  }}
                  onClick={() => !isUploading && fileInputRef.current?.click()}
                  className={`rounded-xl border-2 border-dashed p-5 text-center cursor-pointer transition-all ${
                    isDragging
                      ? 'border-cyan-400 bg-cyan-950/60 shadow-glow-cyan'
                      : 'border-cyan-500/35 bg-abyss-800/60 hover:border-cyan-400/60 hover:bg-abyss-800/90'
                  } ${isUploading ? 'opacity-60 pointer-events-none' : ''}`}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept=".mp4,.mkv,.webm,.mov,.m4v,.avi,.m4a,.mp3,.ogg,.opus,.wav,.aac,.srt,.vtt,.json3,.srv1,.ttml,.ass,.ssa"
                    onChange={(e) => {
                      handleFilesSelected(e.target.files)
                      e.target.value = ''
                    }}
                    className="hidden"
                  />
                  <svg
                    className="w-8 h-8 mx-auto mb-2 text-cyan-400"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.8}
                      d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                    />
                  </svg>
                  <p className="text-sm font-semibold text-slate-100">
                    Drop video/audio & subtitle files here
                  </p>
                  <p className="text-xs text-slate-400 mt-1">
                    Video is stripped to audio-only in your browser — never stored on the server.
                  </p>
                </div>

                {/* Selected Files Summary */}
                <div className="space-y-2">
                  {mediaFile ? (
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-abyss-800/90 border border-cyan-500/30">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-cyan-300">
                          {isVideoFile(mediaFile) ? 'Video (audio extracted locally)' : 'Audio'}
                        </div>
                        <div className="text-sm text-slate-100 truncate">{mediaFile.name}</div>
                        <div className="text-xs text-slate-400 font-mono">{formatFileSize(mediaFile.size)}</div>
                      </div>
                      {!isUploading && (
                        <button
                          type="button"
                          onClick={() => setMediaFile(null)}
                          className="text-xs text-slate-400 hover:text-rose-300 px-2 py-1 rounded-lg hover:bg-abyss-750"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="text-xs text-slate-400 px-1">
                      Media: <span className="text-slate-300">.mp4, .mkv, .webm, .m4a, .mp3, .wav, .ogg</span>
                    </div>
                  )}

                  {subtitleFile ? (
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-abyss-800/90 border border-teal-500/30">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-teal-300">Subtitles</div>
                        <div className="text-sm text-slate-100 truncate">{subtitleFile.name}</div>
                        <div className="text-xs text-slate-400 font-mono">{formatFileSize(subtitleFile.size)}</div>
                      </div>
                      {!isUploading && (
                        <button
                          type="button"
                          onClick={() => setSubtitleFile(null)}
                          className="text-xs text-slate-400 hover:text-rose-300 px-2 py-1 rounded-lg hover:bg-abyss-750"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="text-xs text-slate-400 px-1">
                      Subtitles (.srt, .vtt, .json3):{' '}
                      <span className="text-slate-300">
                        {mediaFile && isVideoFile(mediaFile)
                          ? 'optional if embedded in video, otherwise drop here'
                          : 'required alongside audio'}
                      </span>
                    </div>
                  )}
                </div>

                {/* Title Input */}
                <div>
                  <label htmlFor="upload-title" className="block text-sm font-semibold text-cyan-300 mb-2">
                    Title
                  </label>
                  <input
                    id="upload-title"
                    type="text"
                    maxLength={200}
                    disabled={isUploading}
                    value={uploadTitle}
                    onChange={(e) => setUploadTitle(e.target.value)}
                    placeholder="Auto-filled from file name..."
                    className="w-full px-4 py-2.5 bg-abyss-800/90 border-2 border-cyan-500/30 text-slate-100 placeholder:text-slate-500 rounded-xl focus:outline-none focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/40 transition-all disabled:opacity-60"
                  />
                </div>
              </div>
            ) : (
              <>
                <div className="mb-4">
                  <label htmlFor="text-title" className="block text-sm font-semibold text-cyan-300 mb-2">
                    Title
                  </label>
                  <input
                    id="text-title"
                    type="text"
                    maxLength={200}
                    value={textTitle}
                    onChange={(e) => setTextTitle(e.target.value)}
                    placeholder="Enter a title for this lesson..."
                    className="w-full px-4 py-2.5 bg-abyss-800/90 border-2 border-cyan-500/30 text-slate-100 placeholder:text-slate-500 rounded-xl focus:outline-none focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/40 transition-all"
                  />
                </div>
                <div className="mb-6">
                  <label htmlFor="text-content" className="block text-sm font-semibold text-cyan-300 mb-2">
                    Paragraph Content
                  </label>
                  <textarea
                    id="text-content"
                    rows={4}
                    maxLength={20000}
                    value={textContent}
                    onChange={(e) => setTextContent(e.target.value)}
                    placeholder="Paste the paragraph text to practice..."
                    className="w-full px-4 py-2.5 bg-abyss-800/90 border-2 border-cyan-500/30 text-slate-100 placeholder:text-slate-500 rounded-xl focus:outline-none focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/40 resize-none transition-all"
                  />
                </div>
              </>
            )}

            {/* Playlist Selection */}
            <div className="mb-6">
              <label className="block text-sm font-semibold text-cyan-300 mb-2">
                Select Playlist
              </label>

              {/* Existing Playlists */}
              <div className="space-y-2 mb-4">
                {playlists.map((playlist) => (
                  <label
                    key={playlist.id}
                    className={`flex items-center p-3 border rounded-xl cursor-pointer transition-all ${
                      selectedPlaylistId === playlist.id
                        ? 'border-cyan-400/70 bg-cyan-950/60 shadow-glow-cyan'
                        : 'border-cyan-500/20 bg-abyss-800/50 hover:border-cyan-500/40 hover:bg-abyss-800/80'
                    }`}
                  >
                    <input
                      type="radio"
                      name="playlist"
                      value={playlist.id}
                      checked={selectedPlaylistId === playlist.id}
                      onChange={() => setSelectedPlaylistId(playlist.id)}
                      className="mr-3 accent-cyan-400"
                    />
                    <div className="flex flex-row items-center w-full justify-between pl-2 pr-1 sm:px-6">
                      <div className="text-sm font-medium text-slate-100">{playlist.name}</div>
                      <div className="text-xs text-cyan-400/80 font-mono">{playlist.video_count} videos</div>
                    </div>
                  </label>
                ))}
              </div>

              {/* Create New Playlist */}
              <div className="border-t border-cyan-500/20 pt-4">
                <label className="block text-sm font-semibold text-cyan-300 mb-2">
                  Or Create New Playlist
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newPlaylistName}
                    onChange={(e) => setNewPlaylistName(e.target.value)}
                    placeholder="Enter playlist name..."
                    className="flex-1 min-w-0 px-4 py-2.5 bg-abyss-800/90 border-2 border-cyan-500/30 text-slate-100 placeholder:text-slate-500 rounded-xl focus:outline-none focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/40 transition-all"
                    onKeyPress={(e) => {
                      if (e.key === 'Enter') {
                        handleCreatePlaylist()
                      }
                    }}
                  />
                  <button
                    onClick={handleCreatePlaylist}
                    disabled={isCreatingPlaylist || !newPlaylistName.trim()}
                    className="px-4 py-2.5 bg-gradient-to-r from-cyan-500 to-teal-500 hover:from-cyan-400 hover:to-teal-400 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold rounded-xl shadow-glow-cyan transition-all"
                  >
                    {isCreatingPlaylist ? 'Creating…' : 'Create'}
                  </button>
                </div>
              </div>
            </div>

            {isUploading && (
              <div ref={progressBannerRef} className="mb-4 rounded-xl bg-cyan-950/50 border border-cyan-500/30 p-3">
                <div className="flex items-center justify-between text-xs text-cyan-200 mb-1.5">
                  <span>{uploadStage || 'Processing...'}</span>
                  {typeof uploadPercent === 'number' && (
                    <span className="font-mono">{uploadPercent}%</span>
                  )}
                </div>
                <div className="w-full h-2 bg-abyss-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-cyan-400 to-teal-400 transition-all duration-200"
                    style={{ width: `${typeof uploadPercent === 'number' ? Math.max(5, uploadPercent) : 30}%` }}
                  />
                </div>
              </div>
            )}

            {error && (
              <div ref={errorBannerRef} className="mb-4 bg-rose-950/70 border border-rose-500/40 rounded-xl p-3.5">
                <p className="text-sm text-rose-300">{String(error)}</p>
              </div>
            )}

            <div className="flex gap-3">
              <button
                onClick={onClose}
                disabled={isUploading}
                className="flex-1 px-4 py-2.5 border border-cyan-500/30 bg-abyss-800/80 text-slate-200 font-semibold rounded-xl hover:text-cyan-300 hover:border-cyan-400/60 hover:bg-abyss-750 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
              >
                Cancel
              </button>
              <button
                onClick={handleImport}
                disabled={
                  isUploading ||
                  !selectedPlaylistId ||
                  (importType === 'youtube'
                    ? !youtubeUrl.trim()
                    : importType === 'upload'
                      ? !mediaFile
                      : !textTitle.trim() || !textContent.trim())
                }
                className="flex-1 px-4 py-2.5 bg-gradient-to-r from-cyan-500 via-teal-500 to-sky-600 hover:from-cyan-400 hover:via-teal-400 hover:to-sky-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold rounded-xl shadow-glow-cyan transition-all transform hover:scale-[1.02] active:scale-[0.98]"
              >
                {isUploading ? 'Processing…' : 'Import'}
              </button>
            </div>
          </>
        </div>
      </div>
    </div>
  )
}
