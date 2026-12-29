import musicSdk from '@/utils/musicSdk'
import { toNewMusicInfo } from '@/utils'
import { getLyricInfo } from '@/core/music'
import { buildLyricInfo } from '@/core/music/utils'
import {
  formatDuration,
  parseIntervalSeconds,
  scoreLyricCandidate,
  searchLrclib,
  type LyricSearchQuery,
} from '@/core/music/lrclib'
import playerState from '@/store/player/state'
import { setMusicInfo } from '@/core/player/playInfo'
import { saveLyric, markLyricPreferCache } from '@/utils/data'
import { updateListMusics } from '@/core/list'

export type ManualLyricSource = 'kw' | 'kg' | 'tx' | 'wy' | 'mg' | 'lrclib'

export interface ManualLyricCandidate {
  key: string
  source: ManualLyricSource
  sourceName: string
  name: string
  singer: string
  albumName: string
  duration: number
  interval: string
  hasSyncedLyric: boolean | null
  score: number
  musicInfo?: LX.Music.MusicInfoOnline
  syncedLyric?: string
  plainLyric?: string
}

const PLATFORM_SOURCES: Array<{ id: Exclude<ManualLyricSource, 'lrclib'>, name: string }> = [
  { id: 'kw', name: '酷我' },
  { id: 'kg', name: '酷狗' },
  { id: 'tx', name: 'QQ音乐' },
  { id: 'wy', name: '网易云' },
  { id: 'mg', name: '咪咕' },
]

export const searchManualLyricCandidates = async(query: LyricSearchQuery): Promise<ManualLyricCandidate[]> => {
  const keyword = `${query.name} ${query.singer}`.trim()
  if (!keyword) return []

  const platformTasks: Array<Promise<ManualLyricCandidate[]>> = PLATFORM_SOURCES.map(async({ id, name: sourceName }) => {
    const result = await musicSdk[id].musicSearch.search(keyword, 1, 15).catch(() => null)
    const list = Array.isArray(result?.list) ? result.list : []
    return list.map((item: any) => {
      const musicInfo = toNewMusicInfo(item) as LX.Music.MusicInfoOnline
      const duration = parseIntervalSeconds(musicInfo.interval)
      return {
        key: `${id}_${musicInfo.id}`,
        source: id,
        sourceName,
        name: musicInfo.name,
        singer: musicInfo.singer,
        albumName: musicInfo.meta.albumName ?? '',
        duration,
        interval: musicInfo.interval ? musicInfo.interval : formatDuration(duration),
        hasSyncedLyric: null,
        score: scoreLyricCandidate(query, {
          name: musicInfo.name,
          singer: musicInfo.singer,
          albumName: musicInfo.meta.albumName,
          duration,
        }),
        musicInfo,
      } satisfies ManualLyricCandidate
    })
  })

  const lrclibTask: Promise<ManualLyricCandidate[]> = searchLrclib(query.name, query.singer).then(candidates => candidates.map(candidate => ({
    key: `lrclib_${candidate.id}`,
    source: 'lrclib' as const,
    sourceName: 'LRCLIB',
    name: candidate.name,
    singer: candidate.singer,
    albumName: candidate.albumName,
    duration: candidate.duration,
    interval: formatDuration(candidate.duration),
    hasSyncedLyric: !!candidate.syncedLyric,
    score: scoreLyricCandidate(query, {
      name: candidate.name,
      singer: candidate.singer,
      albumName: candidate.albumName,
      duration: candidate.duration,
      hasSyncedLyric: !!candidate.syncedLyric,
    }),
    syncedLyric: candidate.syncedLyric,
    plainLyric: candidate.plainLyric,
  } satisfies ManualLyricCandidate))).catch(() => [] as ManualLyricCandidate[])

  const groups = await Promise.all([...platformTasks, lrclibTask])
  const seen = new Set<string>()
  return groups.flat()
    .filter(candidate => {
      if (seen.has(candidate.key)) return false
      seen.add(candidate.key)
      return true
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 60)
}

export const fetchManualLyric = async(candidate: ManualLyricCandidate): Promise<LX.Player.LyricInfo> => {
  if (candidate.source == 'lrclib') {
    if (!candidate.syncedLyric) throw new Error('该候选没有同步歌词')
    return buildLyricInfo({
      lyric: candidate.syncedLyric,
      tlyric: '',
      rlyric: '',
      lxlyric: '',
    })
  }
  if (!candidate.musicInfo) throw new Error('候选信息不完整')
  const lyricInfo = await getLyricInfo({ musicInfo: candidate.musicInfo, isRefresh: true })
  const rawLyric = lyricInfo.rawlrcInfo.lyric ?? lyricInfo.lyric
  if (!/\[\d{1,2}:.*\d{1,4}\]/.test(rawLyric)) {
    throw new Error('该候选没有同步歌词')
  }
  return lyricInfo
}

export const applyManualLyric = async(
  candidate: ManualLyricCandidate,
  lyricInfo: LX.Player.LyricInfo,
  fixTags: boolean,
): Promise<void> => {
  const playMusicInfo = playerState.playMusicInfo
  const current = playMusicInfo.musicInfo
  if (!current) throw new Error('当前没有正在播放的歌曲')
  const info = 'progress' in current ? current.metadata.musicInfo : current

  await saveLyric(info as LX.Music.MusicInfo, lyricInfo.rawlrcInfo)
  if (info.source == 'local') await markLyricPreferCache(info.id).catch(() => {})

  if (fixTags) {
    info.name = candidate.name
    info.singer = candidate.singer
    info.meta.albumName = candidate.albumName
    if (playMusicInfo.listId && !('progress' in current)) {
      await updateListMusics([{ id: playMusicInfo.listId, musicInfo: info as LX.Music.MusicInfo }]).catch(() => {})
    }
  }

  setMusicInfo({
    name: String(info.name),
    singer: String(info.singer),
    album: info.meta.albumName ?? '',
    lrc: lyricInfo.lyric,
    tlrc: lyricInfo.tlyric,
    lxlrc: lyricInfo.lxlyric,
    rlrc: lyricInfo.rlyric,
    rawlrc: lyricInfo.rawlrcInfo.lyric,
  })
  global.app_event.lyricUpdated()
}

export const lyricPreviewLines = (lyric: string, count = 6): string[] => lyric
  .split(/\r?\n/)
  .map(line => line.replace(/\[(?:\d{1,2}:){1,2}\d{2}(?:\.\d+)?\]/g, '').trim())
  .filter(Boolean)
  .slice(0, count)
