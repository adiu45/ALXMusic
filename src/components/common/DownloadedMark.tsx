import { useEffect, useState } from 'react'
import Text from './Text'
import { useTheme } from '@/store/theme/hook'
import { getFilePath, init, subscribe } from '@/core/download'

// 已下载对勾: 在线歌曲已下载到本地时在时长左侧显示, 下载完成即时出现
export default ({ item }: { item: { id: string, source: string } }) => {
  const theme = useTheme()
  const [downloaded, setDownloaded] = useState(false)
  useEffect(() => {
    if (item.source == 'local') return
    let mounted = true
    const check = () => { if (mounted) setDownloaded(!!getFilePath(item)) }
    void init().then(check).catch(() => {})
    const unsubscribe = subscribe(check)
    check()
    return () => { mounted = false; unsubscribe() }
  }, [item.id, item.source])
  if (!downloaded) return null
  return <Text size={13} color={theme['c-primary-font']} style={{ marginRight: 6, fontWeight: 'bold' }}>✓</Text>
}
