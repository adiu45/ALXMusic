import { httpFetch } from '@/utils/request'

export interface LrclibCandidate {
  id: number
  name: string
  singer: string
  albumName: string
  duration: number
  instrumental: boolean
  plainLyric: string
  syncedLyric: string
}

export interface LyricSearchQuery {
  name: string
  singer: string
  albumName?: string
  interval?: string | null
}

const USER_AGENT = 'ALXMusic v1.9.34-alx (https://github.com/adiu45/ALXMusic)'

export const cleanLyricSearchText = (str: string): string => (str || '')
  .replace(/[（(][ぁ-んァ-ヶー・\s]+[）)]/g, '')
  .replace(/[（([【][^）)\]】]*(?:HD|高画质|高畫質|歌词|歌詞|cover|日文|中文|TV|MV|official|官方)[^）)\]】]*[）)\]】]/gi, '')
  .replace(/\b(?:HD|TV|MV)\b/gi, '')
  .replace(/\s+/g, ' ')
  .trim()

export const guessLyricSearchQuery = (name: string, singer: string): { name: string, singer: string } => {
  let cleanName = cleanLyricSearchText(name)
  let cleanSinger = cleanLyricSearchText(singer)
    .replace(/[^\p{L}\p{N}\s&・.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  // 常见乱标签: 歌名里直接连着歌手, 如 whiteeeenあの頃～...～, 艺术家又是乱码
  const latinPrefix = /^([A-Za-z][A-Za-z0-9._-]{2,})(?=[\u0080-\uFFFF])/.exec(cleanName)
  if (latinPrefix && (!cleanSinger || cleanSinger.length < 2 || /TV|HD/i.test(singer))) {
    cleanSinger = latinPrefix[1]
    cleanName = cleanName.slice(latinPrefix[1].length).trim()
  }

  const dashParts = cleanName.split(/\s+-\s+/).map(part => part.trim()).filter(Boolean)
  if (dashParts.length == 2 && (!cleanSinger || cleanSinger.length < 2)) {
    // 文件名式标题无法确定顺序时, 保持歌名不变, 只在歌手为空时采用后半段
    cleanSinger = dashParts[1]
    cleanName = dashParts[0]
  }

  return { name: cleanName, singer: cleanSinger }
}

export const parseIntervalSeconds = (interval?: string | null): number => {
  if (!interval) return 0
  const parts = interval.split(':').map(part => parseInt(part, 10))
  if (parts.some(Number.isNaN)) return 0
  return parts.reduce((total, part) => total * 60 + part, 0)
}

export const formatDuration = (seconds: number): string => {
  if (!seconds || !Number.isFinite(seconds)) return '--:--'
  const total = Math.round(seconds)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const normalize = (str: string): string => cleanLyricSearchText(str)
  .toLowerCase()
  .replace(/[\s'".,，。&、()（）[\]`~\-<>|/\\:：;；!！?？]/g, '')

const textScore = (query: string, value: string, exactScore: number, includesScore: number): number => {
  const q = normalize(query)
  const v = normalize(value)
  if (!q || !v) return 0
  if (q == v) return exactScore
  if (v.includes(q) || q.includes(v)) return includesScore
  return 0
}

export const scoreLyricCandidate = (
  query: LyricSearchQuery,
  candidate: { name: string, singer: string, albumName?: string, duration?: number, hasSyncedLyric?: boolean },
): number => {
  let score = 0
  score += textScore(query.name, candidate.name, 60, 35)
  score += textScore(query.singer, candidate.singer, 30, 18)
  if (query.albumName && candidate.albumName) score += textScore(query.albumName, candidate.albumName, 10, 5)
  const targetDuration = parseIntervalSeconds(query.interval)
  if (targetDuration && candidate.duration) {
    const diff = Math.abs(targetDuration - candidate.duration)
    if (diff <= 2) score += 25
    else if (diff <= 5) score += 18
    else if (diff <= 10) score += 8
    else if (diff > 30) score -= 20
  }
  if (candidate.hasSyncedLyric) score += 12
  return score
}

export const searchLrclib = async(name: string, singer: string): Promise<LrclibCandidate[]> => {
  const cleanName = cleanLyricSearchText(name)
  const cleanSinger = cleanLyricSearchText(singer)
  if (!cleanName && !cleanSinger) return []

  const params = new URLSearchParams()
  if (cleanName) params.set('track_name', cleanName)
  else params.set('q', cleanSinger)
  if (cleanName && cleanSinger) params.set('artist_name', cleanSinger)

  const { body } = await httpFetch(`https://lrclib.net/api/search?${params.toString()}`, {
    method: 'get',
    headers: {
      'User-Agent': USER_AGENT,
    },
  }).promise
  if (!Array.isArray(body)) return []

  return body.map((item: any) => ({
    id: Number(item.id),
    name: String(item.trackName ?? ''),
    singer: String(item.artistName ?? ''),
    albumName: String(item.albumName ?? ''),
    duration: Number(item.duration ?? 0),
    instrumental: !!item.instrumental,
    plainLyric: String(item.plainLyrics ?? ''),
    syncedLyric: String(item.syncedLyrics ?? ''),
  })).filter(item => item.name && !item.instrumental)
}

export const getLrclibLyricInfo = async(query: LyricSearchQuery): Promise<LX.Music.LyricInfo> => {
  const guessed = guessLyricSearchQuery(query.name, query.singer)
  const candidates = await searchLrclib(guessed.name, guessed.singer)
  const targetDuration = parseIntervalSeconds(query.interval)
  const usable = candidates
    .filter(candidate => candidate.syncedLyric && /\[\d{1,2}:.*\d{1,4}\]/.test(candidate.syncedLyric))
    .map(candidate => ({ candidate, score: scoreLyricCandidate({ ...query, ...guessed }, { ...candidate, hasSyncedLyric: true }) }))
    .filter(({ candidate, score }) => {
      if (score < 70) return false
      if (targetDuration && candidate.duration && Math.abs(targetDuration - candidate.duration) > 5) return false
      return true
    })
    .sort((a, b) => b.score - a.score)

  const best = usable[0]?.candidate
  if (!best) throw new Error('lrclib lyric not found')
  return {
    lyric: best.syncedLyric,
    tlyric: '',
    rlyric: '',
    lxlyric: '',
  }
}
