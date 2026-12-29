import musicSdk, { findMusic } from '@/utils/musicSdk'
import {
  // getOtherSource as getOtherSourceFromStore,
  // saveOtherSource as saveOtherSourceFromStore,
  getMusicUrl as getStoreMusicUrl,
  getPlayerLyric as getStoreLyric,
} from '@/utils/data'
import { langS2T, toNewMusicInfo, toOldMusicInfo } from '@/utils'
import { assertApiSupport } from '@/utils/tools'
import settingState from '@/store/setting/state'
import { requestMsg } from '@/utils/message'
import BackgroundTimer from 'react-native-background-timer'
import { apis } from '@/utils/musicSdk/api-source'
import {
  initSourceHealth,
  recordSuccess,
  recordFail,
  probeAudioUrl,
  pushEvent,
} from './sourceHealth'
import { isBadSource, saveReserve } from './urlReserve'
import { getMinMusicDuration, parseIntervalSeconds } from './duration'
import { getLrclibLyricInfo } from './lrclib'


// 去掉歌手/歌名里括号中的读音备注, 如 松任谷由実(まつとうやゆみ) -> 松任谷由実
// 备注只用于显示, 带进搜索词会让平台搜不到
export const stripReadingAnnotation = (str: string): string =>
  (str || '').replace(/[（(][ぁ-んァ-ヶー・\s]+[）)]/g, '').trim()

const getOtherSourcePromises = new Map()
export const existTimeExp = /\[\d{1,2}:.*\d{1,4}\]/
const otherSourceCache = new Map<LX.Music.MusicInfo | LX.Download.ListItem, LX.Music.MusicInfoOnline[]>()

export const getOtherSource = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false): Promise<LX.Music.MusicInfoOnline[]> => {
  // if (!isRefresh) {
  //   const cachedInfo = await getOtherSourceFromStore(musicInfo.id)
  //   if (cachedInfo.length) return cachedInfo
  // }
  if (otherSourceCache.has(musicInfo)) return otherSourceCache.get(musicInfo)!
  let key: string
  let searchMusicInfo: {
    name: string
    singer: string
    source: string
    albumName: string
    interval: string
  }
  if ('progress' in musicInfo) {
    key = `local_${musicInfo.id}`
    searchMusicInfo = {
      name: stripReadingAnnotation(musicInfo.metadata.musicInfo.name),
      singer: stripReadingAnnotation(musicInfo.metadata.musicInfo.singer),
      source: musicInfo.metadata.musicInfo.source,
      albumName: musicInfo.metadata.musicInfo.meta.albumName,
      interval: musicInfo.metadata.musicInfo.interval ?? '',
    }
  } else {
    key = `${musicInfo.source}_${musicInfo.id}`
    searchMusicInfo = {
      name: stripReadingAnnotation(musicInfo.name),
      singer: stripReadingAnnotation(musicInfo.singer),
      source: musicInfo.source,
      albumName: musicInfo.meta.albumName,
      interval: musicInfo.interval ?? '',
    }
  }
  if (getOtherSourcePromises.has(key)) return getOtherSourcePromises.get(key)

  const promise = new Promise<LX.Music.MusicInfoOnline[]>((resolve, reject) => {
    let timeout: null | number = BackgroundTimer.setTimeout(() => {
      timeout = null
      reject(new Error('find music timeout'))
    }, 12_000)
    findMusic(searchMusicInfo).then((otherSource) => {
      if (otherSourceCache.size > 10) otherSourceCache.clear()
      const source = otherSource.map(toNewMusicInfo) as LX.Music.MusicInfoOnline[]
      otherSourceCache.set(musicInfo, source)
      resolve(source)
    }).catch(reject).finally(() => {
      if (timeout) BackgroundTimer.clearTimeout(timeout)
    })
  }).then((otherSource) => {
    // if (otherSource.length) void saveOtherSourceFromStore(musicInfo.id, otherSource)
    return otherSource
  }).finally(() => {
    if (getOtherSourcePromises.has(key)) getOtherSourcePromises.delete(key)
  })
  getOtherSourcePromises.set(key, promise)
  return promise
}


export const buildLyricInfo = async(lyricInfo: MakeOptional<LX.Player.LyricInfo, 'rawlrcInfo'>): Promise<LX.Player.LyricInfo> => {
  if (!settingState.setting['player.isS2t']) {
    // @ts-expect-error
    if (lyricInfo.rawlrcInfo) return lyricInfo
    return { ...lyricInfo, rawlrcInfo: { ...lyricInfo } }
  }

  if (settingState.setting['player.isS2t']) {
    const tasks = [
      lyricInfo.lyric ? langS2T(lyricInfo.lyric) : Promise.resolve(''),
      lyricInfo.tlyric ? langS2T(lyricInfo.tlyric) : Promise.resolve(''),
      lyricInfo.rlyric ? langS2T(lyricInfo.rlyric) : Promise.resolve(''),
      lyricInfo.lxlyric ? langS2T(lyricInfo.lxlyric) : Promise.resolve(''),
    ]
    if (lyricInfo.rawlrcInfo) {
      tasks.push(lyricInfo.lyric ? langS2T(lyricInfo.lyric) : Promise.resolve(''))
      tasks.push(lyricInfo.tlyric ? langS2T(lyricInfo.tlyric) : Promise.resolve(''))
      tasks.push(lyricInfo.rlyric ? langS2T(lyricInfo.rlyric) : Promise.resolve(''))
      tasks.push(lyricInfo.lxlyric ? langS2T(lyricInfo.lxlyric) : Promise.resolve(''))
    }
    return Promise.all(tasks).then(([lyric, tlyric, rlyric, lxlyric, lyric_raw, tlyric_raw, rlyric_raw, lxlyric_raw]) => {
      const rawlrcInfo = lyric_raw ? {
        lyric: lyric_raw,
        tlyric: tlyric_raw,
        rlyric: rlyric_raw,
        lxlyric: lxlyric_raw,
      } : {
        lyric,
        tlyric,
        rlyric,
        lxlyric,
      }
      return {
        lyric,
        tlyric,
        rlyric,
        lxlyric,
        rawlrcInfo,
      }
    })
  }

  // @ts-expect-error
  return lyricInfo.rawlrcInfo ? lyricInfo : { ...lyricInfo, rawlrcInfo: { ...lyricInfo } }
}

export const getCachedLyricInfo = async(musicInfo: LX.Music.MusicInfo): Promise<LX.Player.LyricInfo | null> => {
  let lrcInfo = await getStoreLyric(musicInfo)
  // lrcInfo = {}
  if (existTimeExp.test(lrcInfo.lyric) && lrcInfo.tlyric != null) {
    // if (musicInfo.lrc.startsWith('\ufeff[id:$00000000]')) {
    //   let str = musicInfo.lrc.replace('\ufeff[id:$00000000]\n', '')
    //   commit('setLrc', { musicInfo, lyric: str, tlyric: musicInfo.tlrc, lxlyric: musicInfo.tlrc })
    // } else if (musicInfo.lrc.startsWith('[id:$00000000]')) {
    //   let str = musicInfo.lrc.replace('[id:$00000000]\n', '')
    //   commit('setLrc', { musicInfo, lyric: str, tlyric: musicInfo.tlrc, lxlyric: musicInfo.tlrc })
    // }

    // if (lrcInfo.lxlyric == null) {
    //   switch (musicInfo.source) {
    //     case 'kg':
    //     case 'kw':
    //     case 'mg':
    //       break
    //     default:
    //       return lrcInfo
    //   }
    // } else
    if (lrcInfo.rlyric == null) {
      if (!['wy', 'kg'].includes(musicInfo.source)) return lrcInfo
    } else return lrcInfo
  }
  return null
}

export const getOnlineOtherSourceMusicUrlByLocal = async(musicInfo: LX.Music.MusicInfoLocal, isRefresh: boolean): Promise<{
  url: string
  quality: LX.Quality
  isFromCache: boolean
}> => {
  if (!await global.lx.apiInitPromise[0]) throw new Error('source init failed')

  const quality = '128k'

  const cachedUrl = await getStoreMusicUrl(musicInfo, quality)
  if (cachedUrl && !isRefresh) return { url: cachedUrl, quality, isFromCache: true }

  let reqPromise
  try {
    reqPromise = apis('local').getMusicUrl(toOldMusicInfo(musicInfo), null).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then(({ url }: { url: string }) => {
    return { url, quality, isFromCache: false }
  })
}

export const getOnlineOtherSourceLyricByLocal = async(musicInfo: LX.Music.MusicInfoLocal, isRefresh: boolean): Promise<{
  lyricInfo: LX.Music.LyricInfo
  isFromCache: boolean
}> => {
  if (!await global.lx.apiInitPromise[0]) throw new Error('source init failed')

  const lyricInfo = await getCachedLyricInfo(musicInfo)
  if (lyricInfo && !isRefresh) return { lyricInfo, isFromCache: true }

  let reqPromise
  try {
    reqPromise = apis('local').getLyric(toOldMusicInfo(musicInfo)).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then((lyricInfo: LX.Music.LyricInfo) => {
    return { lyricInfo, isFromCache: false }
  })
}

export const getOnlineOtherSourcePicByLocal = async(musicInfo: LX.Music.MusicInfoLocal): Promise<{
  url: string
}> => {
  if (!await global.lx.apiInitPromise[0]) throw new Error('source init failed')

  let reqPromise
  try {
    reqPromise = apis('local').getPic(toOldMusicInfo(musicInfo)).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then((url: string) => {
    return { url }
  })
}

export const TRY_QUALITYS_LIST = ['flac24bit', 'flac', '320k'] as const
type TryQualityType = typeof TRY_QUALITYS_LIST[number]
export const getPlayQuality = (highQuality: LX.Quality, musicInfo: LX.Music.MusicInfoOnline): LX.Quality => {
  let type: LX.Quality = '128k'
  if (TRY_QUALITYS_LIST.includes(highQuality as TryQualityType)) {
    let list = global.lx.qualityList[musicInfo.source]

    let t = TRY_QUALITYS_LIST
      .slice(TRY_QUALITYS_LIST.indexOf(highQuality as TryQualityType))
      .find(q => musicInfo.meta._qualitys[q] && list?.includes(q))

    if (t) type = t
  }
  return type
}

const currentApiSource = () => settingState.setting['common.apiSource'] || ''

const QUALITY_ORDER: LX.Quality[] = ['flac24bit', 'flac', '320k', '192k', '128k']
// 指定音质在候选源上不存在时, 自动降到它实际有的最高音质.
// 否则播放能用 128k 的源, 下载却因要求 320k/flac 被整源跳过.
const resolveCandidateQuality = (musicInfo: LX.Music.MusicInfoOnline, quality?: LX.Quality): LX.Quality | null => {
  if (!quality) return getPlayQuality(settingState.setting['player.playQuality'], musicInfo)
  const start = Math.max(QUALITY_ORDER.indexOf(quality), 0)
  return QUALITY_ORDER.slice(start).find(q => musicInfo.meta._qualitys[q]) ?? null
}

/**
 * 并行竞速换源: 所有能拿到目标音质的源**同时全上**, 第一个经过验证真的能播的胜出.
 * 不做健康度过滤/排序/冷却, 也不限制并发数 -- 某些源对某首歌不行不代表对别的歌不行,
 * 所以能不能出结果交给这一轮的实际请求去判定.
 */
export const raceOtherSourceMusicUrl = async({ musicInfos, quality, onToggleSource, owner }: {
  musicInfos: LX.Music.MusicInfoOnline[]
  quality?: LX.Quality
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  // 正在播的那首歌, 备胎池/坏源表都按它的 id 记; 不传就用候选自己的 id
  owner?: LX.Music.MusicInfo | LX.Music.MusicInfoOnline
}): Promise<{ url: string, musicInfo: LX.Music.MusicInfoOnline, quality: LX.Quality, isFromCache: boolean }> => {
  await initSourceHealth()
  const apiSource = currentApiSource()
  const candidates: LX.Music.MusicInfoOnline[] = []
  const seen = new Set<string>()
  const minDur = getMinMusicDuration()
  const ownerDur = owner ? parseIntervalSeconds(owner.interval) : 0
  for (const mi of musicInfos) {
    if (!assertApiSupport(mi.source)) continue
    if (seen.has(mi.source)) continue
    // 这首歌上已经播放失败过的源不再浪费一次请求
    if (isBadSource(owner ?? mi, mi.source)) continue
    const q = resolveCandidateQuality(mi, quality)
    if (!q) continue
    // 元信息就写着不到阈值(且原曲本该更长) -> 基本是试听片段, 直接跳过
    const candDur = parseIntervalSeconds(mi.interval)
    if (minDur > 0 && ownerDur >= minDur && candDur > 0 && candDur < minDur) continue
    seen.add(mi.source)
    candidates.push(mi)
  }
  if (!candidates.length) throw new Error(global.i18n.t('toggle_source_failed'))

  const batch = candidates
  pushEvent(`开始竞速 ${batch.length} 源: ${batch.map(m => m.source).join(' / ')}`)

  return new Promise((resolve, reject) => {
    let pending = batch.length
    let lastErr: any = null
    let settled = false

    const fail = (mi: LX.Music.MusicInfoOnline, t0: number, err: any) => {
      recordFail(apiSource, mi.source, Date.now() - t0, err)
      lastErr = err
      pending--
      if (pending <= 0 && !settled) {
        settled = true
        pushEvent(`全部失败 (${batch.map(m => m.source).join(',')})`)
        reject(lastErr ?? new Error(global.i18n.t('toggle_source_failed')))
      }
    }

    for (const mi of batch) {
      const t0 = Date.now()
      const q = resolveCandidateQuality(mi, quality) ?? '128k'
      let reqPromise: Promise<{ url: string, type: LX.Quality }>
      try {
        reqPromise = musicSdk[mi.source].getMusicUrl(toOldMusicInfo(mi), q).promise
      } catch (err) {
        reqPromise = Promise.reject(err)
      }
      // eslint-disable-next-line @typescript-eslint/promise-function-async
      reqPromise.then(async({ url, type }) => {
        const ok = await probeAudioUrl(url)
        if (!ok) throw new Error('url probe failed')
        // 已经有人胜出: 这条也探活通过, 存进备胎池, 等播放器真的出事再拿出来
        if (settled) {
          saveReserve(owner ?? mi, mi.source, type, url)
          return
        }
        const ms = Date.now() - t0
        recordSuccess(apiSource, mi.source, ms)
        pushEvent(`${mi.source} 命中 ${type} ${ms}ms`)
        settled = true
        onToggleSource(mi)
        resolve({ musicInfo: mi, url, quality: type, isFromCache: false })
      }).catch(err => {
        fail(mi, t0, err)
      })
    }
  })
}

/**
 * 全源竞速: 每次取链接都让「当前源 + 所有匹配到的其他源」同时上,
 * 谁先返回且通过验证就用谁. 搜索和取链是并行的, 当前源不会因此变慢.
 */
export const getMusicUrlFromAllSources = async({ musicInfo, quality, onToggleSource }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  onToggleSource?: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<{ url: string, quality: LX.Quality, source: string, musicInfo: LX.Music.MusicInfoOnline }> => {
  await initSourceHealth()
  const apiSource = currentApiSource()
  const minDur = getMinMusicDuration()
  const ownerDur = parseIntervalSeconds(musicInfo.interval)
  let settled = false
  let pending = 0
  let searchDone = false
  let lastErr: any = null
  const tried = new Set<string>()

  return new Promise((resolve, reject) => {
    const finishIfDone = () => {
      if (settled || !searchDone || pending > 0) return
      settled = true
      pushEvent('全源竞速: 全部失败')
      reject(lastErr ?? new Error(global.i18n.t('toggle_source_failed')))
    }

    const attempt = (mi: LX.Music.MusicInfoOnline) => {
      if (settled || tried.has(mi.source)) return
      if (!assertApiSupport(mi.source)) return
      if (isBadSource(musicInfo, mi.source)) return
      const q = resolveCandidateQuality(mi, quality)
      if (!q) return
      const candDur = parseIntervalSeconds(mi.interval)
      if (minDur > 0 && ownerDur >= minDur && candDur > 0 && candDur < minDur) return
      tried.add(mi.source)
      pending++
      const t0 = Date.now()
      let reqPromise: Promise<{ url: string, type: LX.Quality }>
      try {
        reqPromise = musicSdk[mi.source].getMusicUrl(toOldMusicInfo(mi), q).promise
      } catch (err) {
        reqPromise = Promise.reject(err)
      }
      // eslint-disable-next-line @typescript-eslint/promise-function-async
      reqPromise.then(async({ url, type }) => {
        const ok = await probeAudioUrl(url)
        if (!ok) throw new Error('url probe failed')
        // 已经有人胜出: 这条也探活通过, 存进备胎池, 等播放器真的出事再拿出来
        if (settled) {
          saveReserve(musicInfo, mi.source, type, url)
          return
        }
        const ms = Date.now() - t0
        recordSuccess(apiSource, mi.source, ms)
        pushEvent(`${mi.source} 命中 ${type} ${ms}ms (全源竞速)`)
        settled = true
        onToggleSource?.(mi)
        resolve({ url, quality: type, source: mi.source, musicInfo: mi })
      }).catch((err: any) => {
        recordFail(apiSource, mi.source, Date.now() - t0, err)
        lastErr = err
      }).finally(() => {
        pending--
        finishIfDone()
      })
    }

    pushEvent(`全源竞速开始: ${musicInfo.source}`)
    attempt(musicInfo)
    // 其他源需要先做一次匹配搜索, 放到后台并行, 不阻塞当前源
    void getOtherSource(musicInfo, true).then(list => {
      searchDone = true
      for (const mi of list) {
        if (mi.source != musicInfo.source) attempt(mi)
      }
      finishIfDone()
    }).catch(() => {
      searchDone = true
      finishIfDone()
    })
  })
}

/**
 * 强制从「别的源」取链接 (播放器已经报错, 说明当前源给的链接是死的).
 * 不做"先试当前源"这一步, 直接换源竞速.
 */
export const getMusicUrlFromOtherSources = async({ musicInfo, quality }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
}): Promise<{ url: string, quality: LX.Quality, source: string }> => {
  const otherSource = await getOtherSource(musicInfo, true)
  const list = otherSource.filter(item => item.source != musicInfo.source)
  if (!list.length) throw new Error(global.i18n.t('toggle_source_failed'))
  const result = await raceOtherSourceMusicUrl({
    musicInfos: list,
    quality,
    onToggleSource: () => {},
    owner: musicInfo,
  })
  return { url: result.url, quality: result.quality, source: result.musicInfo.source }
}

export const getOnlineOtherSourceMusicUrl = async({ musicInfos, quality, onToggleSource, isRefresh, retryedSource = [] }: {
  musicInfos: LX.Music.MusicInfoOnline[]
  quality?: LX.Quality
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  isFromCache: boolean
}> => {
  if (!await global.lx.apiInitPromise[0]) throw new Error('source init failed')

  let musicInfo: LX.Music.MusicInfoOnline | null = null
  let itemQuality: LX.Quality | null = null
  // eslint-disable-next-line no-cond-assign
  while (musicInfo = (musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    if (!assertApiSupport(musicInfo.source)) continue
    itemQuality = quality ?? getPlayQuality(settingState.setting['player.playQuality'], musicInfo)
    if (!musicInfo.meta._qualitys[itemQuality]) continue

    console.log('try toggle to: ', musicInfo.source, musicInfo.name, musicInfo.singer, musicInfo.interval)
    onToggleSource(musicInfo)
    break
  }
  if (!musicInfo || !itemQuality) throw new Error(global.i18n.t('toggle_source_failed'))

  const cachedUrl = await getStoreMusicUrl(musicInfo, itemQuality)
  if (cachedUrl && !isRefresh) return { url: cachedUrl, musicInfo, quality: itemQuality, isFromCache: true }

  let reqPromise
  try {
    reqPromise = musicSdk[musicInfo.source].getMusicUrl(toOldMusicInfo(musicInfo), itemQuality).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  // retryedSource.includes(musicInfo.source)
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  return reqPromise.then(({ url, type }: { url: string, type: LX.Quality }) => {
    return { musicInfo, url, quality: type, isFromCache: false }
    // eslint-disable-next-line @typescript-eslint/promise-function-async
  }).catch((err: any) => {
    if (err.message == requestMsg.tooManyRequests) throw err
    console.log(err)
    return getOnlineOtherSourceMusicUrl({ musicInfos, quality, onToggleSource, isRefresh, retryedSource })
  })
}

/**
 * 获取在线音乐URL
 */
export const handleGetOnlineMusicUrl = async({ musicInfo, quality, onToggleSource, isRefresh, allowToggleSource }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  isRefresh: boolean
  allowToggleSource: boolean
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  isFromCache: boolean
}> => {
  if (!await global.lx.apiInitPromise[0]) throw new Error('source init failed')
  // console.log(musicInfo.source)
  const targetQuality = quality ?? getPlayQuality(settingState.setting['player.playQuality'], musicInfo)

  let reqPromise
  try {
    reqPromise = musicSdk[musicInfo.source].getMusicUrl(toOldMusicInfo(musicInfo), targetQuality).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  return reqPromise.then(({ url, type }: { url: string, type: LX.Quality }) => {
    return { musicInfo, url, quality: type, isFromCache: false }
  }).catch(async(err: any) => {
    console.log(err)
    if (!allowToggleSource || err.message == requestMsg.tooManyRequests) throw err
    onToggleSource()
    // eslint-disable-next-line @typescript-eslint/promise-function-async
    return getOtherSource(musicInfo).then(otherSource => {
      // console.log('find otherSource', otherSource.length)
      if (otherSource.length) {
        return raceOtherSourceMusicUrl({
          musicInfos: otherSource.filter(item => item.source != musicInfo.source),
          onToggleSource,
          quality,
          owner: musicInfo,
        }).catch(() => {
          // 竞速全灭时退回原来的串行逻辑, 保证还有最后一条路
          return getOnlineOtherSourceMusicUrl({
            musicInfos: [...otherSource],
            onToggleSource,
            quality,
            isRefresh,
            retryedSource: [musicInfo.source],
          })
        })
      }
      throw err
    })
  })
}


export const getOnlineOtherSourcePicUrl = async({ musicInfos, onToggleSource, isRefresh, retryedSource = [] }: {
  musicInfos: LX.Music.MusicInfoOnline[]
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  let musicInfo: LX.Music.MusicInfoOnline | null = null
  // eslint-disable-next-line no-cond-assign
  while (musicInfo = (musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    // if (!assertApiSupport(musicInfo.source)) continue
    console.log('try toggle to: ', musicInfo.source, musicInfo.name, musicInfo.singer, musicInfo.interval)
    onToggleSource(musicInfo)
    break
  }
  if (!musicInfo) throw new Error(global.i18n.t('toggle_source_failed'))

  if (musicInfo.meta.picUrl && !isRefresh) return { musicInfo, url: musicInfo.meta.picUrl, isFromCache: true }

  let reqPromise
  try {
    reqPromise = musicSdk[musicInfo.source].getPic(toOldMusicInfo(musicInfo))
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  // retryedSource.includes(musicInfo.source)
  return reqPromise.then((url: string) => {
    return { musicInfo, url, isFromCache: false }
    // eslint-disable-next-line @typescript-eslint/promise-function-async
  }).catch((err: any) => {
    console.log(err)
    return getOnlineOtherSourcePicUrl({ musicInfos, onToggleSource, isRefresh, retryedSource })
  })
}

/**
 * 获取在线歌曲封面
 */
export const handleGetOnlinePicUrl = async({ musicInfo, isRefresh, onToggleSource, allowToggleSource }: {
  musicInfo: LX.Music.MusicInfoOnline
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  allowToggleSource: boolean
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  // console.log(musicInfo.source)
  let reqPromise
  try {
    reqPromise = musicSdk[musicInfo.source].getPic(toOldMusicInfo(musicInfo))
  } catch (err) {
    reqPromise = Promise.reject(err)
  }
  return reqPromise.then((url: string) => {
    return { musicInfo, url, isFromCache: false }
  }).catch(async(err: any) => {
    console.log(err)
    if (!allowToggleSource) throw err
    onToggleSource()
    // eslint-disable-next-line @typescript-eslint/promise-function-async
    return getOtherSource(musicInfo).then(otherSource => {
      // console.log('find otherSource', otherSource.length)
      if (otherSource.length) {
        return getOnlineOtherSourcePicUrl({
          musicInfos: [...otherSource],
          onToggleSource,
          isRefresh,
          retryedSource: [musicInfo.source],
        })
      }
      throw err
    })
  })
}


export const getOnlineOtherSourceLyricInfo = async({ musicInfos, onToggleSource, isRefresh, retryedSource = [] }: {
  musicInfos: LX.Music.MusicInfoOnline[]
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
}): Promise<{
  lyricInfo: LX.Music.LyricInfo | LX.Player.LyricInfo
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  let musicInfo: LX.Music.MusicInfoOnline | null = null
  // eslint-disable-next-line no-cond-assign
  while (musicInfo = (musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    // if (!assertApiSupport(musicInfo.source)) continue
    console.log('try toggle to: ', musicInfo.source, musicInfo.name, musicInfo.singer, musicInfo.interval)
    onToggleSource(musicInfo)
    break
  }
  if (!musicInfo) throw new Error(global.i18n.t('toggle_source_failed'))

  if (!isRefresh) {
    const lyricInfo = await getCachedLyricInfo(musicInfo)
    if (lyricInfo) return { musicInfo, lyricInfo, isFromCache: true }
  }

  let reqPromise
  try {
    // TODO: remove any type
    reqPromise = (musicSdk[musicInfo.source].getLyric(toOldMusicInfo(musicInfo)) as any).promise
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  // retryedSource.includes(musicInfo.source)
  return reqPromise.then(async(lyricInfo: LX.Music.LyricInfo) => {
    return existTimeExp.test(lyricInfo.lyric) ? {
      lyricInfo,
      musicInfo,
      isFromCache: false,
    } : Promise.reject(new Error('failed'))
    // eslint-disable-next-line @typescript-eslint/promise-function-async
  }).catch((err: any) => {
    console.log(err)
    return getOnlineOtherSourceLyricInfo({ musicInfos, onToggleSource, isRefresh, retryedSource })
  })
}

/**
 * 获取在线歌词信息
 */
export const handleGetOnlineLyricInfo = async({ musicInfo, onToggleSource, isRefresh, allowToggleSource }: {
  musicInfo: LX.Music.MusicInfoOnline
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  allowToggleSource: boolean
}): Promise<{
  musicInfo: LX.Music.MusicInfoOnline
  lyricInfo: LX.Music.LyricInfo | LX.Player.LyricInfo
  isFromCache: boolean
}> => {
  // console.log(musicInfo.source)
  let reqPromise
  try {
    // TODO: remove any type
    reqPromise = (musicSdk[musicInfo.source].getLyric(toOldMusicInfo(musicInfo)) as any).promise
  } catch (err) {
    reqPromise = Promise.reject(err)
  }
  return reqPromise.then(async(lyricInfo: LX.Music.LyricInfo) => {
    return existTimeExp.test(lyricInfo.lyric) ? {
      musicInfo,
      lyricInfo,
      isFromCache: false,
    } : Promise.reject(new Error('failed'))
  }).catch(async(err: any) => {
    console.log(err)
    if (!allowToggleSource) throw err

    onToggleSource()
    return getOtherSource(musicInfo).then(async otherSource => {
      // console.log('find otherSource', otherSource.length)
      if (otherSource.length) {
        try {
          return await getOnlineOtherSourceLyricInfo({
            musicInfos: [...otherSource],
            onToggleSource,
            isRefresh,
            retryedSource: [musicInfo.source],
          })
        } catch {}
      }
      // 平台都找不到时, 后台自动去 LRCLIB 找同步歌词
      const lyricInfo = await getLrclibLyricInfo({
        name: musicInfo.name,
        singer: musicInfo.singer,
        albumName: musicInfo.meta.albumName,
        interval: musicInfo.interval,
      })
      return { musicInfo, lyricInfo, isFromCache: false }
    }).catch(() => { throw err })
  })
}
