import { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, Modal, ScrollView, TouchableOpacity, View } from 'react-native'
import { Icon } from '@/components/common/Icon'
import Text from '@/components/common/Text'
import Input from '@/components/common/Input'
import CheckBox from '@/components/common/CheckBox'
import { useTheme } from '@/store/theme/hook'
import { scaleSizeW } from '@/utils/pixelRatio'
import { createStyle, toast } from '@/utils/tools'
import playerState from '@/store/player/state'
import { guessLyricSearchQuery } from '@/core/music/lrclib'
import {
  applyManualLyric,
  fetchManualLyric,
  lyricPreviewLines,
  searchManualLyricCandidates,
  type ManualLyricCandidate,
} from '@/core/player/manualLyric'

// 手动歌词候选窗: 普通歌曲由后台自动匹配; 自动找不到或匹配错时, 在这里改词并自己挑候选
export default () => {
  const theme = useTheme()
  const [visible, setVisible] = useState(false)
  const [name, setName] = useState('')
  const [singer, setSinger] = useState('')
  const [candidates, setCandidates] = useState<ManualLyricCandidate[]>([])
  const [searching, setSearching] = useState(false)
  const [selected, setSelected] = useState<ManualLyricCandidate | null>(null)
  const [preview, setPreview] = useState<LX.Player.LyricInfo | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [applying, setApplying] = useState(false)
  const [fixTags, setFixTags] = useState(false)
  const queryRef = useRef({ albumName: '', interval: '' })

  const handleSearch = useCallback(async(searchName: string, searchSinger: string) => {
    if (!searchName.trim() && !searchSinger.trim()) {
      toast('先填歌名或歌手')
      return
    }
    setSearching(true)
    setSelected(null)
    setPreview(null)
    try {
      const result = await searchManualLyricCandidates({
        name: searchName.trim(),
        singer: searchSinger.trim(),
        albumName: queryRef.current.albumName,
        interval: queryRef.current.interval,
      })
      setCandidates(result)
      if (!result.length) toast('没搜到候选，换个歌名或歌手试试')
    } catch {
      setCandidates([])
      toast('歌词搜索失败，检查网络后再试')
    } finally {
      setSearching(false)
    }
  }, [])

  const handleOpen = () => {
    const musicInfo = playerState.playMusicInfo.musicInfo
    if (!musicInfo) {
      toast('当前没有正在播放的歌曲')
      return
    }
    const info = 'progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo
    const guessed = guessLyricSearchQuery(info.name, info.singer)
    queryRef.current = { albumName: info.meta.albumName ?? '', interval: info.interval ?? '' }
    setName(guessed.name)
    setSinger(guessed.singer)
    setCandidates([])
    setSelected(null)
    setPreview(null)
    setFixTags(false)
    setVisible(true)
    void handleSearch(guessed.name, guessed.singer)
  }

  const handleSelect = async(candidate: ManualLyricCandidate) => {
    setSelected(candidate)
    setPreview(null)
    setPreviewing(true)
    try {
      setPreview(await fetchManualLyric(candidate))
    } catch (err: any) {
      toast(String(err?.message ?? '这个候选的歌词取不到'))
    } finally {
      setPreviewing(false)
    }
  }

  const handleApply = async() => {
    if (!selected || !preview) return
    setApplying(true)
    try {
      await applyManualLyric(selected, preview, fixTags)
      toast(`歌词已换成 ${selected.sourceName} 的版本`)
      setVisible(false)
    } catch {
      toast('应用歌词失败')
    } finally {
      setApplying(false)
    }
  }

  const size = scaleSizeW(36)
  return (
    <>
      <TouchableOpacity style={{ width: size, height: size, marginLeft: 5, justifyContent: 'center', alignItems: 'center' }} activeOpacity={0.5} onPress={handleOpen}>
        <Icon name="search-2" color={theme['c-font-label']} size={24} />
      </TouchableOpacity>
      <Modal visible={visible} transparent animationType="fade" onRequestClose={() => { setVisible(false) }}>
        <View style={styles.mask}>
          <View style={[styles.panel, { backgroundColor: theme['c-content-background'] }]}>
            <View style={styles.header}>
              <Text size={17}>手动找歌词</Text>
              <TouchableOpacity style={styles.closeBtn} onPress={() => { setVisible(false) }}>
                <Icon name="close" color={theme['c-font-label']} size={18} />
              </TouchableOpacity>
            </View>
            <View style={[styles.inputRow, { borderColor: theme['c-200'] }]}>
              <Text size={13} color={theme['c-font-label']} style={styles.inputLabel}>歌名</Text>
              <Input value={name} onChangeText={setName} placeholder="歌曲名" clearBtn />
            </View>
            <View style={[styles.inputRow, { borderColor: theme['c-200'] }]}>
              <Text size={13} color={theme['c-font-label']} style={styles.inputLabel}>歌手</Text>
              <Input value={singer} onChangeText={setSinger} placeholder="歌手名" clearBtn />
            </View>
            <View style={styles.actionRow}>
              <CheckBox check={fixTags} onChange={setFixTags} label="同时修正歌名/歌手" />
              <TouchableOpacity style={[styles.searchBtn, { backgroundColor: theme['c-primary'] }]} disabled={searching} onPress={() => { void handleSearch(name, singer) }}>
                <Text size={14} color={theme['c-button-font']}>{searching ? '搜索中…' : '搜索'}</Text>
              </TouchableOpacity>
            </View>
            {searching
              ? <View style={styles.loading}><ActivityIndicator color={theme['c-primary']} /></View>
              : (
                  <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
                    {candidates.map(candidate => (
                      <TouchableOpacity
                        key={candidate.key}
                        style={[styles.candidate, { borderColor: theme['c-200'] }, selected?.key == candidate.key && { backgroundColor: theme['c-primary-background'] }]}
                        onPress={() => { void handleSelect(candidate) }}
                      >
                        <Text size={14} numberOfLines={1}>{candidate.name}</Text>
                        <Text size={12} color={theme['c-font-label']} numberOfLines={1}>
                          {candidate.singer || '未知歌手'} · {candidate.sourceName} · {candidate.interval}
                          {candidate.hasSyncedLyric === true ? ' · 同步歌词' : candidate.hasSyncedLyric === false ? ' · 无同步歌词' : ''}
                          {candidate.albumName ? ` · ${candidate.albumName}` : ''}
                        </Text>
                      </TouchableOpacity>
                    ))}
                    {!candidates.length && <Text size={13} color={theme['c-font-label']} style={styles.empty}>还没有候选，改一下歌名或歌手再搜。</Text>}
                  </ScrollView>
                )}
            {selected && (
              <View style={[styles.preview, { borderColor: theme['c-200'] }]}>
                <Text size={13} color={theme['c-font-label']}>预览：{selected.name} · {selected.sourceName}</Text>
                {previewing
                  ? <ActivityIndicator color={theme['c-primary']} style={styles.previewLoading} />
                  : preview
                    ? lyricPreviewLines(preview.rawlrcInfo.lyric ?? preview.lyric).map((line, index) => <Text key={index} size={13} numberOfLines={1}>{line}</Text>)
                    : <Text size={13} color={theme['c-font-label']}>这个候选没有可用的同步歌词，换一个试试。</Text>}
                <TouchableOpacity
                  style={[styles.applyBtn, { backgroundColor: theme['c-primary'], opacity: preview && !applying ? 1 : 0.45 }]}
                  disabled={!preview || applying}
                  onPress={() => { void handleApply() }}
                >
                  <Text size={14} color={theme['c-button-font']}>{applying ? '应用中…' : '用这份歌词'}</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        </View>
      </Modal>
    </>
  )
}

const styles = createStyle({
  mask: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: 16 },
  panel: { width: '100%', maxHeight: '92%', borderRadius: 10, padding: 16 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  closeBtn: { padding: 4 },
  inputRow: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, marginBottom: 10, height: 44, flexGrow: 0, flexShrink: 0 },
  inputLabel: { width: 42 },
  actionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, flexGrow: 0, flexShrink: 0 },
  searchBtn: { borderRadius: 6, paddingHorizontal: 18, paddingVertical: 8 },
  loading: { minHeight: 160, alignItems: 'center', justifyContent: 'center' },
  list: { maxHeight: 360, flexShrink: 1 },
  candidate: { borderBottomWidth: 1, paddingVertical: 9, paddingHorizontal: 6 },
  empty: { paddingVertical: 24, textAlign: 'center' },
  preview: { borderTopWidth: 1, marginTop: 10, paddingTop: 10, gap: 3 },
  previewLoading: { marginVertical: 12 },
  applyBtn: { alignSelf: 'flex-end', borderRadius: 6, paddingHorizontal: 18, paddingVertical: 8, marginTop: 8 },
})
