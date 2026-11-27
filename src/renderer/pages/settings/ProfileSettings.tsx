import { useTranslation } from 'react-i18next'

import { AccountSignOutButton } from '@renderer/components/AccountSignOutButton'
import { SettingGroup, SettingsContentColumn } from '@renderer/components/SettingsPrimitives'
import { UserProfileEditor } from '@renderer/components/UserProfileEditor'
import { cherryServices } from '@shared/data/presets/nova'

import { NovaAccount } from './ProviderSettings'
import { SubscriptionSettings } from './SubscriptionSettings'

export function ProfileSettings() {
  const { t } = useTranslation()
  return (
    <SettingsContentColumn>
      <div className="space-y-6">
        <SettingGroup id="setting-profile-profile" heading={t('settings.profile.title')}>
          <UserProfileEditor />
        </SettingGroup>
        {cherryServices.enabled ? (
          <>
            <SubscriptionSettings />
            <AccountSignOutButton />
          </>
        ) : (
          // NOVA Studio has no Cherry account: the profile shows the NOVA account, balance and top-up.
          <NovaAccount providerId="nova" />
        )}
      </div>
    </SettingsContentColumn>
  )
}
