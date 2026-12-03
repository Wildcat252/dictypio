/**
 * API client. Uses relative /api so Vite proxy forwards to backend.
 * A build served from a different origin than the API (Firebase Hosting)
 * sets VITE_API_BASE_URL to the API's origin.
 */
import axios from 'axios'

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '',
  headers: { 'Content-Type': 'application/json' },
})

const TOKEN_KEY = 'dictypio_token'

export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setAuthToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Storage unavailable (private mode): the session just won't survive a reload.
  }
}

/**
 * Wakes the server and resolves once it answers. A sleeping host (Cloud Run
 * scaled to zero) takes a while to start, and until it does every request
 * fails or hangs, so the app waits here instead of showing a lesson it cannot
 * yet drive. Shared, so every caller waits on the same polling loop. Gives up
 * after MAX_WAKE_WAIT_MS and resolves false: the app then carries on as it
 * would with the server down rather than hanging forever.
 */
const MAX_WAKE_WAIT_MS = 120_000
const WAKE_RETRY_DELAYS_MS = [400, 800, 1500, 2500]
let serverReady = false
let serverWake: Promise<boolean> | null = null

export function isServerReady(): boolean {
  return serverReady
}

export function waitForServer(): Promise<boolean> {
  if (serverReady) return Promise.resolve(true)
  serverWake ??= (async () => {
    const startedAt = Date.now()
    for (let attempt = 0; Date.now() - startedAt < MAX_WAKE_WAIT_MS; attempt++) {
      try {
        const res = await api.get('/api/health', { timeout: 8000 })
        // A host that is still starting can answer with a placeholder page.
        if (res.data?.status === 'healthy') {
          serverReady = true
          return true
        }
      } catch {
        // not up yet
      }
      const delay = WAKE_RETRY_DELAYS_MS[Math.min(attempt, WAKE_RETRY_DELAYS_MS.length - 1)]
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    serverWake = null // allow a later caller to try again
    return false
  })()
  return serverWake
}

/** Fired when the server rejects our session, so AuthContext can send the user to sign in. */
export const AUTH_LOGOUT_EVENT = 'auth:logout'

api.interceptors.request.use((config) => {
  const token = getAuthToken()
  if (token) config.headers.Authorization = `Bearer ${token}`
  // The instance defaults to application/json; let the browser set the
  // multipart boundary whenever a FormData body is sent.
  if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
    delete config.headers['Content-Type']
  }
  return config
})

api.interceptors.response.use(
  (res) => res,
  (err) => {
    const url: string = err.config?.url ?? ''
    // A 401 from the sign-in form itself is a wrong password, not a dead session.
    const isSessionCheck = !url.startsWith('/api/auth/') || url === '/api/auth/me'
    if (err.response?.status === 401 && isSessionCheck) {
      setAuthToken(null)
      window.dispatchEvent(new CustomEvent(AUTH_LOGOUT_EVENT))
    }
    return Promise.reject(err)
  }
)

export interface AuthUser {
  id: number
  email: string | null
  /** Optional name shown instead of the email. */
  display_name: string | null
  is_superuser: boolean
  created_at: string | null
}

interface TokenResponse {
  access_token: string
  user: AuthUser
}

export async function fetchAuthConfig(): Promise<{ auth_enabled: boolean }> {
  return (await api.get('/api/auth/config')).data
}

export async function fetchMe(): Promise<AuthUser> {
  return (await api.get('/api/auth/me')).data
}

export async function login(email: string, password: string): Promise<TokenResponse> {
  return (await api.post('/api/auth/login', { email, password })).data
}

export async function register(email: string, password: string): Promise<TokenResponse> {
  return (await api.post('/api/auth/register', { email, password })).data
}

export async function forgotPassword(email: string): Promise<{ message: string }> {
  return (await api.post('/api/auth/forgot-password', { email })).data
}

export async function resetPassword(token: string, newPassword: string): Promise<{ message: string }> {
  return (await api.post('/api/auth/reset-password', { token, new_password: newPassword })).data
}

/** Empty string clears the name. */
export async function updateDisplayName(displayName: string): Promise<AuthUser> {
  return (await api.patch('/api/account', { display_name: displayName })).data
}

/** Signs out every other session; the returned token keeps this one going. */
export async function changePassword(currentPassword: string, newPassword: string): Promise<TokenResponse> {
  return (
    await api.post('/api/account/password', {
      current_password: currentPassword,
      new_password: newPassword,
    })
  ).data
}

/** Mails a confirmation link to the new address; the email changes when that link is confirmed. */
export async function requestEmailChange(newEmail: string, currentPassword: string): Promise<{ email: string }> {
  return (
    await api.post('/api/account/email', { new_email: newEmail, current_password: currentPassword })
  ).data
}

export async function confirmEmailChange(token: string): Promise<{ email: string }> {
  return (await api.post('/api/auth/confirm-email-change', { token })).data
}

/** Permanent: removes the account with all its lessons, progress and keys. */
export async function deleteAccount(password: string): Promise<void> {
  await api.post('/api/account/delete', { password })
}

/** Human-readable message from a failed API call, including FastAPI validation errors. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  if (!axios.isAxiosError(err)) return fallback
  if (!err.response) return 'Cannot reach the server. Check your connection and try again.'
  const detail = err.response.data?.detail
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail) && detail.length > 0) {
    return detail
      .map((d: { msg?: string }) => String(d?.msg ?? '').replace(/^Value error, /, ''))
      .filter(Boolean)
      .join(' ')
  }
  return fallback
}

export interface DistributionStats {
  mean: number
  variance: number
  p25: number
  p50: number
  p75: number
}

export interface WordStat {
  word: string
  total_count: number
  incorrect_count: number
  hint_count: number
  incorrect_rate: number
  hint_rate: number
  error_char_count: number
  error_char_rate: number
  average_spell_retry_times: number
  latest_spell_retry_times: number
  /** Sentences in which the hint was revealed 2+ times on this one word. */
  repeat_hint_count: number
}

export interface DailyUserStats {
  date: string
  total_videos_practiced: number
  total_sentences_practiced: number
  total_attempts: number
  total_words_seen: number
  unique_words_seen: number
  total_incorrect_words: number
  total_hints_used: number
  sentence_error_rate?: DistributionStats | null
  sentence_hint_usage?: DistributionStats | null
  sentence_length_words?: DistributionStats | null
  word_length_chars?: DistributionStats | null
}

export interface UserStats {
  total_videos_practiced: number
  total_sentences_practiced: number
  total_attempts: number
  total_words_seen: number
  unique_words_seen: number
  total_incorrect_words: number
  total_hints_used: number
  sentence_error_rate?: DistributionStats | null
  sentence_hint_usage?: DistributionStats | null
  sentence_length_words?: DistributionStats | null
  word_length_chars?: DistributionStats | null
  top_incorrect_words: WordStat[]
  top_hint_words: WordStat[]
  daily: DailyUserStats[]
}

export async function getUserStats(): Promise<UserStats> {
  const { data } = await api.get<UserStats>('/api/user/stats')
  return data
}

export interface PracticeWordStates {
  /** Hidden from the tricky list but recoverable from the word bin. */
  binned: string[]
  /** Permanently removed — never shown again. */
  deleted: string[]
  /** Words the user added by hand. */
  custom: string[]
}

/** Add words by hand to the practice list. Returns the updated state. */
export async function addPracticeWords(words: string[]): Promise<PracticeWordStates> {
  const { data } = await api.post<PracticeWordStates>('/api/user/practice/words/add', { words })
  return data
}

export interface TrickySentence {
  word: string
  sentence: string
  sentence_id: number
  video_id: number
}

/** The most recent sentence each tricky word (hinted twice) was struggled in. */
export async function getTrickySentences(): Promise<TrickySentence[]> {
  const { data } = await api.get<TrickySentence[]>('/api/user/tricky-sentences')
  return data
}

export async function getPracticeWordStates(): Promise<PracticeWordStates> {
  const { data } = await api.get<PracticeWordStates>('/api/user/practice/words')
  return data
}

/** Move a word to the bin (recoverable). */
export async function binPracticeWord(word: string): Promise<void> {
  await api.post('/api/user/practice/words/bin', { word })
}

/** Take a word back out of the bin. */
export async function recoverPracticeWord(word: string): Promise<void> {
  await api.post('/api/user/practice/words/recover', { word })
}

/** Permanently delete a word: clears its history and never shows it again. */
export async function deletePracticeWord(word: string): Promise<void> {
  await api.delete(`/api/user/practice/words/${encodeURIComponent(word)}`)
}

/** This app only supports Google Gemini for LLM and embeddings. */
export type AIProvider = 'gemini'

export interface AIConfig {
  ai_provider: AIProvider
  has_gemini_api_key: boolean
}

export interface SetConfigPayload {
  ai_provider?: AIProvider
  gemini_api_key?: string | null
  // Allow future non-AI config keys without tightening this type too much
  [key: string]: string | number | boolean | null | undefined
}

export async function getConfig(): Promise<AIConfig> {
  const { data } = await api.get<AIConfig>('/api/user/config')
  return data
}

export async function setConfig(config: SetConfigPayload) {
  await api.put('/api/user/config', config)
}

export interface AIKeyHint {
  id: string
  provider: AIProvider
  last4: string
  created_at: string
  is_active: boolean
}

export interface ListAIKeysResponse {
  provider: AIProvider
  ai_provider: string | null
  keys: AIKeyHint[]
}

export async function listAIKeys(): Promise<ListAIKeysResponse> {
  const { data } = await api.get<ListAIKeysResponse>('/api/user/ai-keys', {
    params: { provider: 'gemini' satisfies AIProvider },
  })
  return data
}

export async function addAIKey(key: string, makeActive = true): Promise<AIKeyHint> {
  const { data } = await api.post<AIKeyHint>('/api/user/ai-keys', {
    provider: 'gemini' satisfies AIProvider,
    key,
    make_active: makeActive,
  })
  return data
}

export async function activateAIKey(keyId: string): Promise<void> {
  await api.post('/api/user/ai-keys/' + encodeURIComponent(keyId) + '/activate', null, {
    params: { provider: 'gemini' satisfies AIProvider },
  })
}

export async function deleteAIKey(keyId: string): Promise<void> {
  await api.delete('/api/user/ai-keys/' + encodeURIComponent(keyId), {
    params: { provider: 'gemini' satisfies AIProvider },
  })
}

export interface LessonSessionRecord {
  id: number
  video_id: number
  started_at: string
  ended_at: string | null
  sentences_practiced: number
  correct_chars: number
  hint_count: number
  incorrect_chars: number
  typing_ms: number
}

export async function getLessonSessions(videoId: number): Promise<LessonSessionRecord[]> {
  const { data } = await api.get<LessonSessionRecord[]>(`/api/lessons/${videoId}/sessions`)
  return data
}

export async function saveLessonSession(body: {
  video_id: number
  started_at: string
  ended_at?: string | null
  sentences_practiced: number
  correct_chars: number
  hint_count: number
  incorrect_chars: number
  typing_ms: number
}): Promise<LessonSessionRecord> {
  const { data } = await api.post<LessonSessionRecord>('/api/user/lesson-sessions', body)
  return data
}

export async function upsertCurrentLessonSession(body: {
  video_id: number
  started_at: string
  ended_at?: string | null
  sentences_practiced: number
  correct_chars: number
  hint_count: number
  incorrect_chars: number
  typing_ms: number
}): Promise<LessonSessionRecord> {
  const { data } = await api.put<LessonSessionRecord>('/api/user/lesson-sessions/current', body)
  return data
}

export interface CoachFeedbackRequest {
  video_id?: number | null
  from_date?: string | null
  to_date?: string | null
}

export interface CoachFeedbackResponse {
  summary: string
  suggestions: string[]
}

export async function getCoachFeedback(
  body: CoachFeedbackRequest = {}
): Promise<CoachFeedbackResponse> {
  const { data } = await api.post<CoachFeedbackResponse>('/api/ai/coach/feedback', body)
  return data
}

export interface TranslateResponse {
  translation: string
}

export async function translateText(text: string, targetLang: string): Promise<TranslateResponse> {
  const { data } = await api.post<TranslateResponse>('/api/ai/translate', {
    text,
    target_lang: targetLang,
  })
  return data
}

export interface PracticeRecommendationItem {
  sentence_id: number
  video_id: number
  sentence_text: string
  start_time: number
  end_time: number
  video_title?: string | null
  youtube_url?: string | null
  score: number
  reasons: string[]
}

export interface CoachRecommendPracticeResponse {
  recommendations: PracticeRecommendationItem[]
}

export async function getCoachRecommendations(body: {
  video_id?: number | null
  limit?: number
} = {}): Promise<CoachRecommendPracticeResponse> {
  const { data } = await api.post<CoachRecommendPracticeResponse>(
    '/api/ai/coach/recommend-practice',
    {
      limit: 10,
      ...body,
    }
  )
  return data
}

export async function createPlaylist(name: string): Promise<{ id: number; name: string; created_at: string; video_count: number }> {
  const { data } = await api.post('/api/playlists', { name })
  return data
}

export async function updatePlaylist(playlistId: number, name: string): Promise<{ id: number; name: string; created_at: string; video_count: number }> {
  const { data } = await api.patch(`/api/playlists/${playlistId}`, { name })
  return data
}

export async function deletePlaylist(playlistId: number): Promise<void> {
  await api.delete(`/api/playlists/${playlistId}`)
}

export async function removeVideoFromPlaylist(playlistId: number, videoId: number): Promise<void> {
  await api.delete(`/api/playlists/${playlistId}/videos/${videoId}`)
}

export async function deleteVideo(videoId: number): Promise<void> {
  await api.delete(`/api/youtube/videos/${videoId}`)
}
