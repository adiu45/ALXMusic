import RNFS from 'react-native-fs'
import { getMusicUrl as getOnlineMusicUrl } from '@/core/music/online'
import { getMusicUrlFromOtherSources } from '@/core/music/utils'
import { getMinMusicDuration, parseIntervalSeconds } from '@/core/music/duration'
import { markBadSource } from '@/core/music/urlReserve'
import { readMetadata } from '@/utils/localMediaMetadata'
import { clearMusicUrlByMusic } from '@/utils/data'
import { cp, stat, unlink, existsFile, readDir, privateStorageDirectoryPath, temporaryDirectoryPath, mkdir, externalStorageDirectoryPath, writeFile } from '@/utils/fs'
import { getData, saveData } from '@/plugins/storage'
import settingState from '@/store/setting/state'
import { log } from '@/utils/log'
import { toast, checkStoragePermissions, requestStoragePermission } from '@/utils/tools'

// ALXMusic download manager.
// NOTE: keep this module free of imports from '@/core/music' (circular imports).

const STORAGE_KEY = '@alx_download_list_v1'
const INDEX_KEY = '@alx_downloaded_index_v1'
const TEMP_DIR = temporaryDirectoryPath + '/alx_download'
const DEFAULT_CONCURRENCY = 2
const MAX_CONCURRENCY = 6
// 失败自动重试次数 + 每次重试前的等待(毫秒)
const MAX_RETRY = 3
const RETRY_DELAYS = [2000, 5000, 15000]

type Listener = (list: LX.Download.ListItem[]) => void

let tasks: LX.Download.ListItem[] = []
// 已下载文件索引 id -> 路径, 独立于下载任务列表: 清除已完成不清索引, 播放仍能认出本地文件
let downloadedIndex: Record<string, string> = {}
const listeners = new Set<Listener>()
const running = new Map<string, { jobId: number }>()
let initPromise: Promise<void> | null = null

const isContentUri = (path: string) => path.startsWith('content://')
// "content://.../tree/primary%3ADownload/xxx.mp3" 这种把文件名拼在 tree URI 后面的路径,
// Android 的 DocumentFile.fromTreeUri() 会忽略末尾那段, 直接指回目录本身。
// 拿它去 unlink 会递归清空整个目录 (血的教训: 整个 Download 目录被删光)。
const isTreePath = (path: string) => isContentUri(path) && path.includes('/tree/') && !path.includes('/document/')

const emit = () => {
  const snapshot = tasks.map(t => ({ ...t }))
  listeners.forEach(listener => {
    try {
      listener(snapshot)
    } catch (err) {
      log.error('[ALX] download listener error', err)
    }
  })
}

let persistTimer: ReturnType<typeof setTimeout> | null = null
const persistIndex = () => {
  void saveData(INDEX_KEY, downloadedIndex).catch(() => {})
}
const persist = () => {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    const data = tasks.map(t => ({
      ...t,
      speed: '',
      status: t.status == 'run' ? 'pause' : t.status,
      statusText: t.status == 'run' ? '' : t.statusText,
    }))
    void saveData(STORAGE_KEY, data).catch(err => {
      log.error('[ALX] save download list failed', err)
    })
  }, 300)
}

const ensureDir = async(dir: string) => {
  try {
    const info = await stat(dir)
    if (info.isDirectory) return
  } catch {}
  await mkdir(dir)
}

const sanitizeFileName = (name: string) => {
  let result = name
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/[\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  if (result.length > 120) result = result.substring(0, 120)
  return result || 'unknown'
}

const getUrlExt = (url: string) => {
  try {
    const path = url.split('?')[0].split('#')[0]
    const index = path.lastIndexOf('.')
    if (index < 0) return 'mp3'
    const ext = path.substring(index + 1).toLowerCase()
    return ['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav', 'ape'].includes(ext) ? ext : 'mp3'
  } catch {
    return 'mp3'
  }
}

const buildFileName = (musicInfo: LX.Music.MusicInfoOnline, ext: string, templateOverride?: string) => {
  const template = templateOverride ?? settingState.setting['download.fileName']
  let name = ''
  switch (template) {
    case '歌手 - 歌名':
      name = `${musicInfo.singer || '未知歌手'} - ${musicInfo.name}`
      break
    case '歌名':
      name = musicInfo.name
      break
    case '歌名 - 歌手':
    default:
      name = `${musicInfo.name} - ${musicInfo.singer || '未知歌手'}`
      break
  }
  return sanitizeFileName(name) + '.' + ext
}

// 默认下载到系统公共下载目录: /storage/emulated/0/Download/ALXMusic
const DEFAULT_DOWNLOAD_DIR = externalStorageDirectoryPath + '/Download/ALXMusic'

// 公共目录不一定可写 (Android 11+ 分区存储), 用一次真实写入探测
const canWriteDir = async(dir: string) => {
  const probe = dir + '/.alx_write_test'
  try {
    await writeFile(probe, 'ok')
    await unlink(probe).catch(() => {})
    return true
  } catch {
    return false
  }
}

const getDefaultDownloadDir = async() => {
  try {
    let granted = await checkStoragePermissions()
    if (!granted) granted = !!(await requestStoragePermission())
    if (!granted) return ''
    await ensureDir(DEFAULT_DOWNLOAD_DIR)
    if (await canWriteDir(DEFAULT_DOWNLOAD_DIR)) return DEFAULT_DOWNLOAD_DIR
  } catch (err) {
    log.warn('[ALX] public download dir unavailable', err)
  }
  return ''
}

let fallbackNoticeShown = false

const getTargetPath = async(fileName: string, folder?: string) => {
  const sub = folder ? sanitizeFileName(folder) : ''
  const withFolder = async(base: string) => {
    if (!sub) return base + '/' + fileName
    const dir = base + '/' + sub
    try {
      await ensureDir(dir)
      return dir + '/' + fileName
    } catch {
      // 子文件夹建不了(比如自定义目录权限问题): 退回根目录, 先保证能下载
      return base + '/' + fileName
    }
  }
  const savePath = settingState.setting['download.savePath']
  if (savePath) return withFolder(savePath)
  const publicDir = await getDefaultDownloadDir()
  if (publicDir) return withFolder(publicDir)
  if (!fallbackNoticeShown) {
    fallbackNoticeShown = true
    log.warn('[ALX] fallback to private download dir')
    toast('系统下载目录不可写，已改用应用内目录')
  }
  const dir = privateStorageDirectoryPath + '/ALXMusic/Download'
  await ensureDir(dir)
  return withFolder(dir)
}

const removeFile = async(path: string) => {
  try {
    let target = path
    if (isTreePath(path)) {
      // 先在目录里按名字找到真正的 document URI, 绝不能用 tree 根
      const index = path.lastIndexOf('/')
      const parent = path.substring(0, index)
      const name = path.substring(index + 1)
      if (!name) return
      const list = await readDir(parent).catch(() => null)
      const hit = list?.find(item => item.name == name)
      if (!hit) return
      target = hit.path
    }
    const info = await stat(target).catch(() => null)
    if (!info) return
    // 最后一道保险: 目录一律不动
    if (info.isDirectory) {
      log.warn('[ALX] refuse to remove directory', target)
      return
    }
    if (isContentUri(target)) await unlink(target)
    else if (await RNFS.exists(target)) await RNFS.unlink(target)
  } catch (err) {
    log.warn('[ALX] remove file failed', path, err)
  }
}

const updateTask = (task: LX.Download.ListItem, data: Partial<LX.Download.ListItem>) => {
  Object.assign(task, data)
  emit()
  persist()
}

const getConcurrency = () => {
  const value = settingState.setting['download.maxConcurrent']
  if (typeof value != 'number' || Number.isNaN(value)) return DEFAULT_CONCURRENCY
  return Math.min(Math.max(Math.floor(value), 1), MAX_CONCURRENCY)
}

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

const startNext = () => {
  const concurrency = getConcurrency()
  if (running.size >= concurrency) return
  const waiting = tasks.filter(t => t.status == 'waiting')
  for (const task of waiting) {
    if (running.size >= concurrency) break
    if (running.has(task.id)) continue
    void runTask(task)
  }
}

// 下载验收: 源有时会返回十几秒的平台提示音/试听片段, 文件能下完但不是歌.
// 用歌曲本来的时长对照实际文件时长(读不到时长时退而看文件大小), 明显对不上就判定为假文件.
const checkPreviewFile = async(musicInfo: LX.Music.MusicInfoOnline, filePath: string): Promise<{ isPreview: boolean, actual: number }> => {
  const expected = parseIntervalSeconds(musicInfo.interval)
  const minDur = getMinMusicDuration()
  // 本来就是短歌/时长未知: 不验收, 避免误杀
  if (expected < Math.max(minDur, 60)) return { isPreview: false, actual: 0 }
  const info = await stat(filePath).catch(() => null)
  const size = info ? Number(info.size) : 0
  const metadata = await readMetadata(filePath).catch(() => null)
  const actual = metadata?.interval ?? 0
  const isPreview = actual > 0
    ? actual < expected * 0.6
    : size > 0 && size < 512 * 1024
  return { isPreview, actual }
}

const validateDownloadedFile = async(task: LX.Download.ListItem, tempFile: string, servedSource: string) => {
  const musicInfo = task.metadata.musicInfo
  const { isPreview, actual } = await checkPreviewFile(musicInfo, tempFile)
  if (!isPreview) return
  // 这个源对这首歌给的是假文件: 标记坏源(竞速时跳过), 并清掉可能已缓存的假链接
  markBadSource(musicInfo, servedSource)
  void clearMusicUrlByMusic(musicInfo).catch(() => {})
  const err: any = new Error(global.i18n.t('alx_download_preview_failed', {
    sec: actual > 0 ? Math.round(actual) : '?',
    source: servedSource.toUpperCase(),
  }))
  err.preview = true
  throw err
}

// 单次下载尝试: 取链接 -> 下到临时文件 -> 复制到目标目录. 失败直接抛出, 由 runTask 决定是否重试
const downloadOnce = async(task: LX.Download.ListItem, attempt: number, forceOtherSource = false) => {
  // 最后一轮重试降一档音质: 高音质链接拿不到时, 低音质往往有
  const qualityOrder: LX.Quality[] = ['flac24bit', 'flac', '320k', '192k', '128k']
  const baseQuality = task.metadata.quality
  const quality = attempt >= MAX_RETRY
    ? qualityOrder[Math.min(qualityOrder.indexOf(baseQuality) + 1, qualityOrder.length - 1)] ?? baseQuality
    : baseQuality
  updateTask(task, {
    status: 'run',
    statusText: global.i18n.t('alx_download_getting_url'),
    downloaded: 0,
    total: 0,
    progress: 0,
    speed: '',
  })

  let tempFile = ''
  try {
    // 重试时丢掉上一次可能已失效的链接, 重新取
    if (attempt > 0) task.metadata.url = null
    let servedSource: string = task.metadata.musicInfo.source
    let url = task.metadata.url
    if (!url) {
      if (forceOtherSource) {
        // 上一轮下到的是提示音/试听: 强制去其他平台竞速取链接
        const result = await getMusicUrlFromOtherSources({
          musicInfo: task.metadata.musicInfo,
          quality,
        })
        url = result.url
        servedSource = result.source
      } else {
        url = await getOnlineMusicUrl({
          musicInfo: task.metadata.musicInfo,
          isRefresh: true,
        })
      }
    }
    if (!url) throw new Error('empty url')
    task.metadata.url = url
    const ext = getUrlExt(url)
    task.metadata.ext = ext as LX.Download.FileExt
    const fileName = buildFileName(task.metadata.musicInfo, ext)
    task.metadata.fileName = fileName
    updateTask(task, { statusText: global.i18n.t('alx_download_downloading') })

    await ensureDir(TEMP_DIR)
    tempFile = TEMP_DIR + '/' + task.id.replace(/[^\w.-]/g, '_') + '.' + ext
    await removeFile(tempFile)

    let lastEmit = 0
    let lastBytes = 0
    let lastTime = Date.now()
    const { jobId, promise } = RNFS.downloadFile({
      fromUrl: url,
      toFile: tempFile,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 10; Pixel 3) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Mobile Safari/537.36',
      },
      progressInterval: 500,
      progress: res => {
        if (task.status != 'run') return
        const now = Date.now()
        if (now - lastEmit < 500) return
        lastEmit = now
        const total = res.contentLength > 0 ? res.contentLength : 0
        const progress = total > 0 ? res.bytesWritten / total : 0
        const deltaBytes = res.bytesWritten - lastBytes
        const deltaTime = now - lastTime
        lastBytes = res.bytesWritten
        lastTime = now
        updateTask(task, {
          downloaded: res.bytesWritten,
          total,
          progress,
          speed: total > 0 && deltaTime > 0 ? (deltaBytes / 1024 / (deltaTime / 1000)).toFixed(0) + ' KB/s' : '',
        })
      },
    })
    running.set(task.id, { jobId })
    const result = await promise
    if (result.statusCode && result.statusCode >= 400) {
      // 死链(404等)只说明这个源给的链接失效, 正该换其他平台重试, 不能直接放弃
      markBadSource(task.metadata.musicInfo, servedSource)
      void clearMusicUrlByMusic(task.metadata.musicInfo).catch(() => {})
      task.metadata.url = null
      const err: any = new Error(global.i18n.t('alx_download_dead_link', {
        code: result.statusCode,
        source: servedSource.toUpperCase(),
      }))
      err.deadLink = true
      throw err
    }
    if (task.status != 'run') throw new Error('paused')

    // 验收: 提示音/试听片段在这里被拦下, 不会标记成已完成
    await validateDownloadedFile(task, tempFile, servedSource)

    const target = await getTargetPath(fileName, task.metadata.folder)
    if (await existsFile(target)) await removeFile(target)
    if (isContentUri(target)) {
      await cp(tempFile, target)
      await removeFile(tempFile)
    } else {
      // 公共下载目录和 cache 是不同文件系统, moveFile(rename) 会失败, 用复制
      await cp(tempFile, target)
      await removeFile(tempFile)
    }
    tempFile = ''

    downloadedIndex[task.id] = target
    persistIndex()
    updateTask(task, {
      isComplate: true,
      status: 'completed',
      statusText: global.i18n.t('alx_download_completed'),
      progress: 1,
      speed: '',
      metadata: { ...task.metadata, filePath: target },
    })
    log.info('[ALX] download completed', task.id, target)
  } finally {
    if (tempFile) void removeFile(tempFile)
  }
}

const runTask = async(task: LX.Download.ListItem) => {
  if (running.has(task.id)) return
  // 占位: 重试等待期间也算法在跑, 防止 startNext 重复调度同一首
  running.set(task.id, { jobId: 0 })
  let forceOtherSource = false
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await downloadOnce(task, attempt, forceOtherSource)
        return
      } catch (err: any) {
        // 暂停/被移除时不算失败, 也不重试
        if (task.status != 'run') return
        // 任何失败下一轮都换其他平台竞速, 不再对着同一个源反复重试
        forceOtherSource = true
        if (err?.noRetry || attempt >= MAX_RETRY) throw err
        log.warn('[ALX] download attempt failed, will retry', task.id, attempt + 1, err?.message ?? err)
        updateTask(task, {
          statusText: err?.preview
            ? global.i18n.t('alx_download_preview_retry', { num: attempt + 1, max: MAX_RETRY })
            : global.i18n.t('alx_download_retry', { num: attempt + 1, max: MAX_RETRY }),
          speed: '',
        })
        await sleep(RETRY_DELAYS[attempt] ?? RETRY_DELAYS[RETRY_DELAYS.length - 1])
        if (task.status != 'run') return
      }
    }
  } catch (err: any) {
    log.error('[ALX] download failed', task.id, err?.message ?? err)
    if (task.status != 'pause') {
      updateTask(task, {
        status: 'error',
        statusText: err?.message ?? 'error',
        speed: '',
      })
    }
  } finally {
    running.delete(task.id)
    emit()
    persist()
    startNext()
  }
}

export const init = async() => {
  if (initPromise) return initPromise
  initPromise = (async() => {
    let saved: LX.Download.ListItem[] | null = null
    try {
      const savedIndex = await getData<Record<string, string>>(INDEX_KEY).catch(() => null)
      if (savedIndex && typeof savedIndex == 'object') downloadedIndex = savedIndex
      saved = await getData<LX.Download.ListItem[]>(STORAGE_KEY)
    } catch (err) {
      log.error('[ALX] load download list failed', err)
    }
    if (saved && Array.isArray(saved)) {
      tasks = saved.map(t => ({
        ...t,
        status: t.status == 'run' ? 'pause' : t.status,
        speed: '',
        statusText: t.status == 'run' ? '' : t.statusText,
      }))
    }
    emit()
    // 顺带验收以前已完成的下载: 提示音/试听文件改标失败, 播放时就不会优先播它,
    // 用户清除已完成/重新下载时也能一眼看到哪些是源的问题
    void (async() => {
      let changed = false
      for (const task of tasks) {
        if (!task.isComplate || !task.metadata.filePath) continue
        try {
          await validateDownloadedFile(task, task.metadata.filePath, task.metadata.musicInfo.source)
        } catch (err: any) {
          if (!err?.preview) continue
          task.isComplate = false
          task.status = 'error'
          task.statusText = err.message
          task.progress = 0
          changed = true
        }
      }
      if (changed) {
        emit()
        persist()
      }
    })()
  })()
  return initPromise
}

export const subscribe = (listener: Listener) => {
  listeners.add(listener)
  listener(tasks.map(t => ({ ...t })))
  return () => { listeners.delete(listener) }
}

export const getList = () => tasks.map(t => ({ ...t }))

export const getFilePath = (musicInfo: { id: string }) => {
  const task = tasks.find(t => t.id == musicInfo.id && t.isComplate)
  return task?.metadata.filePath ?? downloadedIndex[musicInfo.id] ?? ''
}

// 扫描下载目录认文件: 记录被清掉时, 按文件名规律(三种命名模板 x 常见扩展名)在下载目录里找,
// 找到后验时长(防提示音文件冒充), 通过就写入索引, 之后播放/批量下载都能直接认出.
let dirListCache: { at: number, files: Map<string, string> } | null = null
const listDownloadFiles = async(): Promise<Map<string, string>> => {
  if (dirListCache && Date.now() - dirListCache.at < 10_000) return dirListCache.files
  const dirs = new Set<string>()
  const savePath = settingState.setting['download.savePath']
  if (savePath) dirs.add(savePath)
  dirs.add(DEFAULT_DOWNLOAD_DIR)
  dirs.add(privateStorageDirectoryPath + '/ALXMusic/Download')
  const files = new Map<string, string>()
  for (const dir of dirs) {
    const list = await readDir(dir).catch(() => null)
    if (!list) continue
    for (const item of list) {
      if (!item.name) continue
      if (item.isDirectory) {
        // 歌单子文件夹(也包括用户手动建的): 往里扫一层, 文件名不变就能认出来
        const sub = await readDir(item.path).catch(() => null)
        if (!sub) continue
        for (const subItem of sub) {
          if (subItem.name && !subItem.isDirectory && !files.has(subItem.name)) files.set(subItem.name, subItem.path)
        }
      } else if (!files.has(item.name)) files.set(item.name, item.path)
    }
  }
  dirListCache = { at: Date.now(), files }
  return files
}

export const findDownloadedFile = async(musicInfo: LX.Music.MusicInfoOnline): Promise<string> => {
  await init()
  const known = getFilePath(musicInfo)
  if (known && await existsFile(known).catch(() => false)) return known
  const files = await listDownloadFiles()
  if (!files.size) return ''
  const templates = ['歌名 - 歌手', '歌手 - 歌名', '歌名']
  const exts = ['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav', 'ape']
  for (const template of templates) {
    for (const ext of exts) {
      const path = files.get(buildFileName(musicInfo, ext, template))
      if (!path) continue
      const { isPreview } = await checkPreviewFile(musicInfo, path)
      if (isPreview) continue
      downloadedIndex[musicInfo.id] = path
      persistIndex()
      return path
    }
  }
  return ''
}

export const getDownloadedTask = (musicInfo: { id: string }) => tasks.find(t => t.id == musicInfo.id)

export interface AddTasksResult {
  added: number
  skippedLocal: number
  skippedExist: number
}

export const addTasks = async(musicInfos: LX.Music.MusicInfo[], options?: { silent?: boolean, folder?: string }): Promise<AddTasksResult> => {
  await init()
  let added = 0
  let skippedLocal = 0
  let skippedExist = 0
  for (const info of musicInfos) {
    // 本地歌曲已经在手机里了, 批量下载时自动跳过
    if (info.source == 'local') {
      skippedLocal++
      continue
    }
    const musicInfo = info as LX.Music.MusicInfoOnline
    // 磁盘上已经有这首歌(记录可能已被清除): 跳过, 不重复下载覆盖
    if (await findDownloadedFile(musicInfo)) {
      skippedExist++
      continue
    }
    const exist = tasks.find(t => t.id == musicInfo.id)
    if (exist) {
      skippedExist++
      if (exist.isComplate && !options?.silent) toast(global.i18n.t('alx_download_tip_exists'))
      // 旧的失败任务从歌单重新加入时, 补上歌单子文件夹
      if (!exist.isComplate && options?.folder && !exist.metadata.folder) exist.metadata.folder = options.folder
      continue
    }
    tasks.unshift({
      id: musicInfo.id,
      isComplate: false,
      status: 'waiting',
      statusText: '',
      downloaded: 0,
      total: 0,
      progress: 0,
      speed: '',
      metadata: {
        musicInfo,
        url: null,
        quality: settingState.setting['player.playQuality'],
        ext: 'mp3',
        fileName: '',
        filePath: '',
        folder: options?.folder,
      },
    })
    added++
  }
  if (added > 0) {
    emit()
    persist()
    startNext()
    if (!options?.silent) toast(global.i18n.t('alx_download_added', { num: added }))
  }
  return { added, skippedLocal, skippedExist }
}

export const pauseTask = (taskId: string) => {
  const task = tasks.find(t => t.id == taskId)
  if (!task) return
  const job = running.get(taskId)
  if (job && job.jobId > 0) {
    try {
      RNFS.stopDownload(job.jobId)
    } catch (err) {
      log.warn('[ALX] stop download failed', err)
    }
  }
  updateTask(task, { status: 'pause', statusText: '', speed: '' })
}

export const resumeTask = (taskId: string) => {
  const task = tasks.find(t => t.id == taskId)
  if (!task || task.isComplate) return
  updateTask(task, { status: 'waiting', statusText: '' })
  startNext()
}

export const removeTask = async(taskId: string, deleteFile = false) => {
  const index = tasks.findIndex(t => t.id == taskId)
  if (index < 0) return
  const task = tasks[index]
  pauseTask(taskId)
  tasks.splice(index, 1)
  if (deleteFile && task.metadata.filePath) {
    await removeFile(task.metadata.filePath)
    delete downloadedIndex[task.id]
    persistIndex()
    dirListCache = null
  }
  emit()
  persist()
}

export const clearCompleted = async(deleteFile = false) => {
  const completed = tasks.filter(t => t.isComplate)
  for (const task of completed) {
    if (deleteFile && task.metadata.filePath) {
      await removeFile(task.metadata.filePath)
      delete downloadedIndex[task.id]
    }
  }
  if (deleteFile) {
    persistIndex()
    dirListCache = null
  }
  tasks = tasks.filter(t => !t.isComplate)
  emit()
  persist()
}

// 设置里改了「同时下载数量」后立即生效(调大时立刻补位)
export const applyConcurrency = () => {
  startNext()
}

// 只重新下载失败的, 不动暂停中的
export const retryFailed = (): number => {
  let count = 0
  for (const task of tasks) {
    if (task.status == 'error') {
      task.status = 'waiting'
      task.statusText = ''
      count++
    }
  }
  if (count) {
    emit()
    persist()
    startNext()
  }
  return count
}

export const startAll = () => {
  for (const task of tasks) {
    if (task.status == 'pause' || task.status == 'error') task.status = 'waiting'
  }
  emit()
  persist()
  startNext()
}
