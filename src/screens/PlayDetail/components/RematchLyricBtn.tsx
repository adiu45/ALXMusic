import { useRef } from 'react'
import { TouchableOpacity } from 'react-native'
import { Icon } from '@/components/common/Icon'
import { useTheme } from '@/store/theme/hook'
import { scaleSizeW } from '@/utils/pixelRatio'
import { toast } from '@/utils/tools'
import playerState from '@/store/player/state'
import { rematchLyric } from '@/core/player/player'

// 歌词重新匹配: 去其他平台搜同一首歌换一份歌词, 连续点可轮换
export default () => {
  const theme = useTheme()
  const busyRef = useRef(false)
  const handlePress = () => {
    if (busyRef.current) return
    const musicInfo = playerState.playMusicInfo.musicInfo
    if (!musicInfo) {
      toast('当前没有正在播放的歌曲')
      return
    }
    const info = 'progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo
    if (info.source == 'local') {
      toast('本地歌曲的歌词来自文件, 不能重新匹配')
      return
    }
    busyRef.current = true
    toast('正在重新匹配歌词…')
    void rematchLyric().then((result) => {
      if (result) toast(`歌词已换成 ${result.source.toUpperCase()} 的版本, 不对就再点一次`)
      else toast('没找到其他版本的歌词')
    }).catch(() => {
      toast('歌词重新匹配失败')
    }).finally(() => {
      busyRef.current = false
    })
  }
  const size = scaleSizeW(36)
  return (
    <TouchableOpacity style={{ width: size, height: size, marginLeft: 5, justifyContent: 'center', alignItems: 'center' }} activeOpacity={0.5} onPress={handlePress}>
      <Icon name="search-2" color={theme['c-font-label']} size={24} />
    </TouchableOpacity>
  )
}
