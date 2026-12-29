import { useEffect, useMemo, useState } from 'react'
import Search from '../Views/Search'
import SongList from '../Views/SongList'
import Mylist from '../Views/Mylist'
import Leaderboard from '../Views/Leaderboard'
import Download from '../Views/Download'
import More from '../Views/More'
import Setting from '../Views/Setting'
import commonState, { type InitState as CommonState } from '@/store/common/state'
import { resolveVisibleNavId } from '@/config/constant'
import { useSettingValue } from '@/store/setting/hook'


const Main = () => {
  const [id, setId] = useState(commonState.navActiveId)
  const showSongListPage = useSettingValue('common.showSongListPage')
  const showLeaderboardPage = useSettingValue('common.showLeaderboardPage')
  const visibleId = resolveVisibleNavId(id, {
    'common.showSongListPage': showSongListPage,
    'common.showLeaderboardPage': showLeaderboardPage,
  })

  useEffect(() => {
    const handleUpdate = (id: CommonState['navActiveId']) => {
      requestAnimationFrame(() => {
        setId(id)
      })
    }
    global.state_event.on('navActiveIdUpdated', handleUpdate)
    return () => {
      global.state_event.off('navActiveIdUpdated', handleUpdate)
    }
  }, [])

  const component = useMemo(() => {
    switch (visibleId) {
      case 'nav_songlist': return <SongList />
      case 'nav_top': return <Leaderboard />
      case 'nav_love': return <Mylist />
      case 'nav_download': return <Download />
      case 'nav_more': return <More />
      case 'nav_setting': return <Setting />
      case 'nav_search':
      default: return <Search />
    }
  }, [visibleId])

  return component
}


export default Main

