import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'

import './OnboardingPage.css'
import { ArrowLeft, Check, KeyRound, Languages, LogIn, SlidersHorizontal, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { WindowControls } from '@renderer/components/WindowControls'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { useDefaultModel, useModels } from '@renderer/hooks/useModel'
import { useProvider, useProviders } from '@renderer/hooks/useProvider'
import { appLanguageOptions, isAppLanguage } from '@renderer/i18n/languages'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import ModelSettings from '@renderer/pages/settings/ModelSettings/ModelSettings'
import { ProviderSetting, ProviderSettingsPage, useProviderModelSync } from '@renderer/pages/settings/ProviderSettings'
import { oauthWithCherryIn } from '@renderer/services/oauth'
import { toast } from '@renderer/services/toast'
import { getAppEdition } from '@renderer/utils/appEdition'
import { isMac, isWin } from '@renderer/utils/platform'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import type { OnboardingProviderSetupStatus } from '@shared/data/preference/preferenceTypes'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import {
  cherryServices,
  NOVA_DEFAULT_UNIQUE_MODEL_ID,
  NOVA_KEY_LABEL,
  NOVA_PROVIDER_ID
} from '@shared/data/presets/nova'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'
import { defaultLanguage } from '@shared/utils/languages'
import { isNonChatModel } from '@shared/utils/model'

import { PrivacyPolicyDialog } from '../privacy/PrivacyPolicyDialog'

type OnboardingStep = 'welcome' | 'provider' | 'select-model'
type OnboardingCompletionStatus = Exclude<OnboardingProviderSetupStatus, 'pending' | 'signed_out'>
type PrivacyChoiceAction = () => void | Promise<void>
interface OnboardingPageProps {
  enableCherryAccountLogin?: boolean
}

const ENABLE_CHERRY_ACCOUNT_LOGIN = false
const CHERRYIN_OAUTH_SERVER = 'https://open.cherryin.ai'
const CHERRYIN_LOGIN_LOADING_TIMEOUT_MS = 10_000
const PESSIMISTIC_PREFERENCE_OPTIONS = { optimistic: false } as const
const isOnboardingModel = (model: Model) =>
  model.isEnabled && !isManagedCherryProviderId(model.providerId) && !isNonChatModel(model)
const ONBOARDING_PREFERENCE_KEYS = {
  providerSetupStatus: 'app.onboarding.provider_setup.status',
  dataCollectionEnabled: 'app.privacy.data_collection.enabled',
  policyVersion: 'app.privacy.policy_version'
} as const

function OnboardingProviderSettings() {
  const router = useMemo(() => {
    const routeTree = createRootRoute({ component: () => <ProviderSettingsPage /> })
    const history = createMemoryHistory({ initialEntries: ['/'] })
    return createRouter({ routeTree, history })
  }, [])

  return <RouterProvider router={router} />
}

export default function OnboardingPage({
  enableCherryAccountLogin = ENABLE_CHERRY_ACCOUNT_LOGIN
}: OnboardingPageProps) {
  const { t } = useTranslation()
  const appEdition = getAppEdition()
  const isNovaOnboarding = !cherryServices.enabled
  const [language, setLanguage] = usePreference('app.language')
  const [{ policyVersion, providerSetupStatus }, updateOnboardingPreferences] = useMultiplePreferences(
    ONBOARDING_PREFERENCE_KEYS,
    PESSIMISTIC_PREFERENCE_OPTIONS
  )
  const { addApiKey, updateProvider } = useProvider('cherryin')
  const { syncProviderModels } = useProviderModelSync('cherryin')
  const { providers: enabledProviders, isLoading: isProvidersLoading } = useProviders({ enabled: true })
  const { provider: novaProvider } = useProvider(NOVA_PROVIDER_ID)
  const hasEnabledNovaKey = novaProvider?.apiKeys.some((key) => key.isEnabled) ?? false
  const { models: enabledModels, isLoading: isModelsLoading } = useModels({ enabled: true })
  const { defaultModel, quickModel, translateModel } = useDefaultModel()
  const [step, setStep] = useState<OnboardingStep>('welcome')
  const [isLoggingIn, setIsLoggingIn] = useState(false)
  const [isCompleting, setIsCompleting] = useState(false)
  const [isUpdatingPrivacy, setIsUpdatingPrivacy] = useState(false)
  const [privacyAccepted, setPrivacyAccepted] = useState(true)
  const [showPrivacyPolicy, setShowPrivacyPolicy] = useState(false)
  const [showNoCloudModelsDialog, setShowNoCloudModelsDialog] = useState(false)
  const loginAttemptRef = useRef(0)
  const loginLoadingTimeoutRef = useRef<number | null>(null)
  const cloudStatusRef = useRef<CherryCloudStatus | null>(null)
  const hasRoutedCloudLoginRef = useRef(false)
  const isCnEdition = appEdition === 'cn'
  const shouldUseCherryAccountLogin = isCnEdition && enableCherryAccountLogin
  const {
    status: cloudStatus,
    login: handleCherryCloudLogin,
    cancelLogin: handleCherryCloudLoginCancel,
    isCancellingLogin: isCancellingCloudLogin,
    isAuthorizing: isCloudAuthorizing
  } = useCherryAccountSession(shouldUseCherryAccountLogin)
  cloudStatusRef.current = cloudStatus
  const eligibleProviderIds = new Set(
    enabledProviders
      .filter(
        (provider) => !isManagedCherryProviderId(provider.id) && (provider.id !== NOVA_PROVIDER_ID || hasEnabledNovaKey)
      )
      .map((provider) => provider.id)
  )
  const canCompleteModelSetup = [defaultModel, quickModel, translateModel].every(
    (model) => model && eligibleProviderIds.has(model.providerId) && isOnboardingModel(model)
  )
  const hasEligibleProvider = eligibleProviderIds.size > 0
  const hasEligibleModel = enabledModels.some(
    (model) => eligibleProviderIds.has(model.providerId) && isOnboardingModel(model)
  )
  const isProviderSetupLoading = isProvidersLoading || isModelsLoading
  const canContinueProviderSetup = !isProviderSetupLoading && hasEligibleProvider && hasEligibleModel
  const providerSetupHint = !isProviderSetupLoading
    ? isNovaOnboarding && !hasEnabledNovaKey
      ? t('nova_ui.settings.connect')
      : !hasEligibleProvider
        ? t('onboarding.provider_setup.missing_provider')
        : !hasEligibleModel
          ? t('onboarding.provider_setup.missing_model')
          : null
    : null
  const resolvedLanguage = i18n.resolvedLanguage ?? i18n.language
  const displayLanguage = isAppLanguage(language)
    ? language
    : isAppLanguage(resolvedLanguage)
      ? resolvedLanguage
      : defaultLanguage
  const displayLanguageLabel = appLanguageOptions.find((option) => option.value === displayLanguage)?.label

  const updateSeededAgentModels = useCallback(async (modelId: UniqueModelId) => {
    const limit = 500
    let page = 1
    let total = 0

    do {
      const response = await dataApiService.get('/agents', { query: { limit, page } })
      const officialAgents = response.items.filter(
        (agent) =>
          isProtectedBuiltinAgentRole(agent.configuration?.builtin_role) &&
          (agent.model === null || agent.model === NOVA_DEFAULT_UNIQUE_MODEL_ID)
      )
      await Promise.all(
        officialAgents.map((agent) => dataApiService.patch(`/agents/${agent.id}`, { body: { model: modelId } }))
      )
      total = response.total
      page += 1
    } while ((page - 1) * limit < total)
  }, [])

  const updateSeededResourceModels = useCallback(
    async (model: Model) => {
      const assistantUpdate = dataApiService
        .get('/assistants', { query: { limit: 2 } })
        .then(async ({ items, total }) => {
          const assistant = total === 1 ? items[0] : undefined
          if (assistant?.modelId === NOVA_DEFAULT_UNIQUE_MODEL_ID) {
            await dataApiService.patch(`/assistants/${assistant.id}`, { body: { modelId: model.id } })
          }
        })

      await Promise.all([assistantUpdate, updateSeededAgentModels(model.id)])
    },
    [updateSeededAgentModels]
  )

  const handleLanguageChange = (value: string) => {
    if (!isAppLanguage(value)) return

    void i18n.changeLanguage(value)
    void setLanguage(value)
  }

  const persistPrivacyChoice = useCallback(async (): Promise<boolean> => {
    setIsUpdatingPrivacy(true)
    try {
      if (privacyAccepted && policyVersion === LATEST_PRIVACY_POLICY_VERSION) {
        return true
      }

      await updateOnboardingPreferences(
        privacyAccepted
          ? { policyVersion: LATEST_PRIVACY_POLICY_VERSION }
          : { dataCollectionEnabled: false, policyVersion: '' }
      )
      return true
    } catch {
      toast.error(t('onboarding.privacy.update_failed'))
      return false
    } finally {
      setIsUpdatingPrivacy(false)
    }
  }, [policyVersion, privacyAccepted, t, updateOnboardingPreferences])

  const updatePrivacyAcceptance = useCallback(
    async (accepted: boolean): Promise<boolean> => {
      setPrivacyAccepted(accepted)
      if (accepted) {
        return true
      }

      setIsUpdatingPrivacy(true)
      try {
        await updateOnboardingPreferences({ dataCollectionEnabled: false, policyVersion: '' })
        return true
      } catch {
        setPrivacyAccepted(true)
        toast.error(t('onboarding.privacy.update_failed'))
        return false
      } finally {
        setIsUpdatingPrivacy(false)
      }
    },
    [t, updateOnboardingPreferences]
  )

  const handlePrivacyPolicyChoice = useCallback(
    async (accepted: boolean) => {
      if (await updatePrivacyAcceptance(accepted)) {
        setShowPrivacyPolicy(false)
      }
    },
    [updatePrivacyAcceptance]
  )

  const complete = useCallback(
    async (status: OnboardingCompletionStatus) => {
      setIsCompleting(true)
      try {
        if (!(await persistPrivacyChoice())) {
          return false
        }
        if (status === 'completed' && defaultModel) {
          await updateSeededResourceModels(defaultModel)
        }
        await updateOnboardingPreferences({ providerSetupStatus: status })
        return true
      } catch {
        toast.error(t('onboarding.toast.complete_failed'))
        return false
      } finally {
        setIsCompleting(false)
      }
    },
    [defaultModel, persistPrivacyChoice, t, updateOnboardingPreferences, updateSeededResourceModels]
  )

  // A user who signed out of NOVA comes back here; once they sign in again their models are still
  // configured, so the app reopens as they left it instead of asking them to set it up again.
  const novaKeyId = novaProvider?.apiKeys.find((key) => key.isEnabled && key.label === NOVA_KEY_LABEL)?.id
  const resumedRef = useRef(false)
  useEffect(() => {
    if (providerSetupStatus !== 'signed_out' || !novaKeyId || !canCompleteModelSetup || resumedRef.current) return
    let cancelled = false
    void (async () => {
      const summary = await ipcApi.request('nova.summary').catch(() => null)
      if (cancelled || !summary?.keyActive) return
      resumedRef.current = true
      if (!(await complete('completed'))) setStep('select-model')
    })()
    return () => {
      cancelled = true
    }
  }, [canCompleteModelSetup, complete, novaKeyId, providerSetupStatus])

  const completeWithCloudAgentModel = useCallback(
    async (modelId: UniqueModelId, expectedStatus: CherryCloudStatus) => {
      setIsCompleting(true)
      try {
        if (!(await persistPrivacyChoice()) || expectedStatus.scopeId !== cloudStatusRef.current?.scopeId) return
        await updateSeededAgentModels(modelId)
        if (expectedStatus.scopeId !== cloudStatusRef.current?.scopeId) return
        await updateOnboardingPreferences({ providerSetupStatus: 'skipped' })
      } catch {
        if (expectedStatus.scopeId === cloudStatusRef.current?.scopeId) {
          toast.error(t('onboarding.toast.complete_failed'))
        }
      } finally {
        setIsCompleting(false)
      }
    },
    [persistPrivacyChoice, t, updateOnboardingPreferences, updateSeededAgentModels]
  )

  const openProviderSetupAfterCloudModelUnavailable = () => {
    setShowNoCloudModelsDialog(false)
    setStep('provider')
  }

  useEffect(() => {
    if (!shouldUseCherryAccountLogin || cloudStatus?.phase !== 'signed-in') {
      hasRoutedCloudLoginRef.current = false
      setShowNoCloudModelsDialog(false)
      return
    }
    if (isProviderSetupLoading || hasRoutedCloudLoginRef.current) return

    hasRoutedCloudLoginRef.current = true
    const expectedStatus = cloudStatus
    void ipcApi
      .request('cherry_cloud.models.sync')
      .then(({ availableModelIds, quotaExhaustedModelIds }) => {
        if (expectedStatus.scopeId !== cloudStatusRef.current?.scopeId) return

        const exhaustedModelIds = new Set(quotaExhaustedModelIds)
        const agentModelId = availableModelIds.agent.find((modelId) => !exhaustedModelIds.has(modelId))
        if (agentModelId) {
          void completeWithCloudAgentModel(agentModelId, expectedStatus)
        } else {
          setShowNoCloudModelsDialog(true)
        }
      })
      .catch(() => {
        if (expectedStatus.scopeId === cloudStatusRef.current?.scopeId) {
          setStep(canContinueProviderSetup ? 'select-model' : 'provider')
        }
      })
  }, [
    canContinueProviderSetup,
    cloudStatus,
    completeWithCloudAgentModel,
    isProviderSetupLoading,
    shouldUseCherryAccountLogin
  ])

  const runAfterPrivacyChoice = useCallback(
    async (action: PrivacyChoiceAction) => {
      if (await persistPrivacyChoice()) {
        await action()
      }
    },
    [persistPrivacyChoice]
  )

  useEffect(
    () => () => {
      if (loginLoadingTimeoutRef.current !== null) {
        window.clearTimeout(loginLoadingTimeoutRef.current)
      }
    },
    []
  )

  const handleCherryInLogin = useCallback(async () => {
    const attemptId = ++loginAttemptRef.current

    if (loginLoadingTimeoutRef.current !== null) {
      window.clearTimeout(loginLoadingTimeoutRef.current)
    }

    setIsLoggingIn(true)
    loginLoadingTimeoutRef.current = window.setTimeout(() => {
      if (loginAttemptRef.current === attemptId) {
        loginLoadingTimeoutRef.current = null
        setIsLoggingIn(false)
      }
    }, CHERRYIN_LOGIN_LOADING_TIMEOUT_MS)

    try {
      await oauthWithCherryIn(
        async (apiKeys) => {
          if (loginAttemptRef.current !== attemptId) return

          const keys = apiKeys
            .split(',')
            .map((key) => key.trim())
            .filter(Boolean)

          await Promise.all(keys.map((key) => addApiKey(key, 'OAuth')))
          await updateProvider({ isEnabled: true })
        },
        { oauthServer: CHERRYIN_OAUTH_SERVER }
      )
      if (loginAttemptRef.current !== attemptId) return

      const cherryInModels = await syncProviderModels()
      if (loginAttemptRef.current !== attemptId) return

      if (!cherryInModels.some((model) => model.isEnabled)) {
        toast.error(t('onboarding.provider_setup.missing_model'))
        setStep('provider')
        return
      }
      toast.success(t('onboarding.toast.connected'))
      setStep('select-model')
    } catch {
      if (loginAttemptRef.current === attemptId) {
        toast.error(t('settings.provider.oauth.error'))
      }
    } finally {
      if (loginAttemptRef.current === attemptId) {
        if (loginLoadingTimeoutRef.current !== null) {
          window.clearTimeout(loginLoadingTimeoutRef.current)
          loginLoadingTimeoutRef.current = null
        }
        setIsLoggingIn(false)
      }
    }
  }, [addApiKey, syncProviderModels, t, updateProvider])

  const isPrimaryLoginPending = isNovaOnboarding
    ? false
    : shouldUseCherryAccountLogin
      ? isCloudAuthorizing
      : isLoggingIn
  const primaryLoginLabel = isNovaOnboarding
    ? t('onboarding.welcome.login_nova')
    : shouldUseCherryAccountLogin
      ? cloudStatus?.phase === 'signed-in'
        ? t('settings.provider.cherry_cloud.logged_in')
        : isCloudAuthorizing
          ? t('settings.provider.cherry_cloud.signing_in')
          : t('onboarding.welcome.login_cherry_cloud')
      : t('onboarding.welcome.login_cherryin')

  const steps = [
    { id: 'welcome', label: t('onboarding.welcome.title'), icon: Sparkles },
    {
      id: 'provider',
      label: t(isNovaOnboarding ? 'settings.provider.nova.title' : 'onboarding.provider_setup.title'),
      icon: KeyRound
    },
    { id: 'select-model', label: t('onboarding.select_model.title'), icon: SlidersHorizontal }
  ] as const
  const current = steps.find((entry) => entry.id === step)!
  return (
    <main className="optical-setup" data-ui="onboarding.view" data-mac={isMac}>
      <header
        className="drag optical-setup-chrome"
        style={isWin ? { minHeight: 'env(titlebar-area-height, 0px)' } : undefined}>
        <div className="optical-setup-brand">
          <img src={AppLogo} alt="" />
          NOVA Studio
        </div>
        <div className="nodrag mr-2 flex items-center gap-1">
          <div data-onboarding-language-select="" className="nodrag">
            <Select value={displayLanguage} onValueChange={handleLanguageChange}>
              <SelectTrigger
                aria-label={t('common.language')}
                size="sm"
                className="nodrag h-7 w-auto gap-1.5 border-0 bg-transparent px-2 text-muted-foreground text-xs shadow-none hover:bg-accent/50 hover:text-foreground focus-visible:bg-accent/50 focus-visible:text-foreground aria-expanded:border-transparent aria-expanded:ring-0 dark:bg-transparent [&_svg]:size-3.5 [&_svg]:opacity-60">
                <Languages className="size-3.5" />
                <SelectValue>{displayLanguageLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                {appLanguageOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <span aria-hidden="true">{option.flag}</span>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="nodrag text-muted-foreground hover:text-foreground"
            onClick={() => void complete('skipped')}
            disabled={isCompleting || isUpdatingPrivacy}>
            {t('onboarding.skip')}
          </Button>
        </div>
        <WindowControls />
      </header>
      <div className="optical-setup-workspace">
        <aside className="optical-setup-index">
          <ol aria-label={t('onboarding.welcome.title')}>
            {steps.map(({ id, label, icon: Icon }) => (
              <li key={id} aria-current={id === step ? 'step' : undefined}>
                <Icon size={16} aria-hidden />
                <span>{label}</span>
              </li>
            ))}
          </ol>
          {step === 'welcome' && (
            <div className="optical-setup-privacy">
              <Checkbox
                id="onboarding-privacy-policy"
                size="sm"
                checked={privacyAccepted}
                disabled={isUpdatingPrivacy}
                aria-label={t('onboarding.privacy.accept_policy')}
                onCheckedChange={(checked) => void updatePrivacyAcceptance(checked === true)}
              />
              <div>
                <span>{t('onboarding.privacy.notice')}</span>
                <button
                  type="button"
                  className="ml-1 cursor-pointer border-0 bg-transparent p-0 text-link text-xs hover:underline"
                  onClick={() => setShowPrivacyPolicy(true)}>
                  {t('onboarding.privacy.policy')}
                </button>
                <span>{t('onboarding.privacy.period')}</span>
              </div>
            </div>
          )}
        </aside>
        <section className="optical-setup-stage" aria-labelledby="studio-setup-title">
          <header className="optical-setup-stage-header">
            {step !== 'welcome' && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={t('common.back')}
                onClick={() => setStep(step === 'provider' ? 'welcome' : 'provider')}>
                <ArrowLeft size={16} />
              </Button>
            )}
            <h1 id="studio-setup-title">{current.label}</h1>
          </header>
          {step === 'welcome' && (
            <div className="optical-setup-welcome">
              <p>{t('onboarding.welcome.subtitle')}</p>
              <div className="optical-setup-auth">
                <Button
                  type="button"
                  size="lg"
                  className="h-11 w-full rounded-xl"
                  loading={isPrimaryLoginPending}
                  disabled={isUpdatingPrivacy || (shouldUseCherryAccountLogin && cloudStatus?.phase === 'signed-in')}
                  onClick={() =>
                    void runAfterPrivacyChoice(
                      isNovaOnboarding
                        ? () => setStep('provider')
                        : shouldUseCherryAccountLogin
                          ? handleCherryCloudLogin
                          : handleCherryInLogin
                    )
                  }>
                  {!isPrimaryLoginPending && <LogIn size={16} />}
                  {primaryLoginLabel}
                </Button>
                {shouldUseCherryAccountLogin && cloudStatus?.phase === 'authorizing' ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    className="h-11 w-full rounded-xl"
                    loading={isCancellingCloudLogin}
                    onClick={() => void handleCherryCloudLoginCancel()}>
                    {t('common.cancel')}
                  </Button>
                ) : null}
                {isNovaOnboarding ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    className="h-11 w-full rounded-xl"
                    disabled={isUpdatingPrivacy}
                    onClick={() => void runAfterPrivacyChoice(() => setStep('provider'))}>
                    <KeyRound size={16} />
                    {t('onboarding.welcome.other_provider')}
                  </Button>
                )}
              </div>
              <small>{isNovaOnboarding ? t('onboarding.welcome.nova_hint') : t('onboarding.welcome.setup_hint')}</small>
            </div>
          )}
          {step === 'provider' && (
            <>
              <div className="optical-setup-provider">
                {isNovaOnboarding ? <ProviderSetting providerId={NOVA_PROVIDER_ID} /> : <OnboardingProviderSettings />}
              </div>
              <footer className="optical-setup-footer">
                <Button type="button" variant="outline" onClick={() => setStep('welcome')}>
                  {t('common.back')}
                </Button>
                <Tooltip
                  content={providerSetupHint}
                  placement="top"
                  classNames={{
                    content:
                      'dark:bg-neutral-100 dark:text-neutral-900 dark:[&_svg]:fill-neutral-100! dark:[&_svg]:stroke-neutral-100!'
                  }}>
                  <Button
                    type="button"
                    aria-disabled={!canContinueProviderSetup}
                    className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    onClick={() => canContinueProviderSetup && setStep('select-model')}>
                    {t('onboarding.provider_setup.next')}
                  </Button>
                </Tooltip>
              </footer>
            </>
          )}
          {step === 'select-model' && (
            <>
              <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'optical-setup-models' }}>
                <ModelSettings
                  autoFillEmptyModels
                  onDefaultModelSelected={updateSeededResourceModels}
                  showSettingsButton={false}
                  showDescription={false}
                  showDividers={false}
                  showPaintingModel={false}
                  modelFilter={isOnboardingModel}
                  compact
                  className="mt-4 min-h-0 w-full flex-none overflow-visible"
                />
              </ScrollArea>
              <footer className="optical-setup-footer">
                <small>{t('onboarding.select_model.change_later')}</small>
                <Button
                  type="button"
                  size="lg"
                  className="w-full"
                  loading={isCompleting}
                  disabled={!canCompleteModelSetup || isUpdatingPrivacy}
                  onClick={() => void complete('completed')}>
                  <Check size={16} />
                  {t('onboarding.select_model.start')}
                </Button>
              </footer>
            </>
          )}
        </section>
      </div>
      <PrivacyPolicyDialog
        open={showPrivacyPolicy}
        onAccept={() => handlePrivacyPolicyChoice(true)}
        onDecline={() => handlePrivacyPolicyChoice(false)}
        acceptButtonText={t('onboarding.privacy.accept_and_continue')}
        isPending={isUpdatingPrivacy}
      />
      <Dialog
        open={showNoCloudModelsDialog}
        onOpenChange={(open) => !open && openProviderSetupAfterCloudModelUnavailable()}>
        <DialogContent size="sm" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t('models.no_matches')}</DialogTitle>
            <DialogDescription>{t('onboarding.cloud.no_available_models')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={openProviderSetupAfterCloudModelUnavailable}>{t('common.confirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  )
}
