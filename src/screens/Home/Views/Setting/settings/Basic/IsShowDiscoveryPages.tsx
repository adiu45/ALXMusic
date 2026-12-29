import { updateSetting } from '@/core/common'
import { useI18n } from '@/lang'
import { createStyle } from '@/utils/tools'
import { memo } from 'react'
import { View } from 'react-native'
import { useSettingValue } from '@/store/setting/hook'

import CheckBoxItem from '../../components/CheckBoxItem'

export default memo(() => {
  const t = useI18n()
  const showSongListPage = useSettingValue('common.showSongListPage')
  const showLeaderboardPage = useSettingValue('common.showLeaderboardPage')

  return (
    <View style={styles.content}>
      <CheckBoxItem
        check={showSongListPage}
        label={t('setting_basic_show_songlist_page')}
        onChange={show => { updateSetting({ 'common.showSongListPage': show }) }}
      />
      <CheckBoxItem
        check={showLeaderboardPage}
        label={t('setting_basic_show_leaderboard_page')}
        onChange={show => { updateSetting({ 'common.showLeaderboardPage': show }) }}
      />
    </View>
  )
})

const styles = createStyle({
  content: {
    marginTop: 5,
  },
})
