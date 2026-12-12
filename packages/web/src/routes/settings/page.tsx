import { useEffect, useMemo, useState } from "react"
import { PageLayout } from "@/components/page-layout"
import { useBreadcrumbs } from "@/context/breadcrumb-context"
import { useOrg } from "@/hooks/use-employees"
import { useModelRegistry } from "@/hooks/use-model-registry"
import { usePageVisibility } from "@/hooks/use-page-visibility"
import { ConfigConflictError, getConfigDocument, putConfigDocument } from "@/lib/api-config"
import { useAuth } from "@/routes/auth-provider"
import { useTheme } from "@/routes/providers"
import { useSettings } from "@/routes/settings-provider"
import type { EnginesResponse } from "@/lib/api"
import { SettingsConnectorsSection } from "./settings-connectors-section"
import type { Config } from "./settings-constants"
import {
  AppearanceSection,
  BrandingSection,
  CooEmojiSection,
  NotificationsSection,
  PairingSection,
  ResetSection,
} from "./settings-page-sections"
import {
  BoardWorkerSection,
  ConfigActions,
  ConfigFeedback,
  ConfigLoadState,
  CronSection,
  EmailSettingsSection,
  EngineConfigurationSection,
  GatewayWorkspacesSection,
  LoggingSection,
  OrchestrationSection,
  RecoveryFallbacksSection,
} from "./settings-config-sections"
import { FieldRow, Section, SettingsInput, SettingsSelect, ToggleSwitch } from "./settings-fields"
import { ConfigConflictNotice } from "./config-conflict-notice"
import { KeyboardShortcutsSection } from "./keyboard-shortcuts-section"
import { ManagementDecisionsSection } from "./settings-management-decisions"
import { SttSettingsSection } from "./stt-section"

type FeedbackState = {
  type: "success" | "error"
  message: string
} | null

type RegistryOption = { value: string; label: string }
const DEFAULT_EFFORT_OPTION: RegistryOption = { value: "default", label: "Default" }

export function registryEffortOptions(
  modelRegistry: EnginesResponse | undefined,
  engine: string,
  model: string | undefined,
  fallback: RegistryOption[],
): RegistryOption[] {
  const entry = modelRegistry?.engines?.[engine]
  if (!entry?.models.length) return fallback
  const selectedModel = model
    ? entry.models.find((candidate) => candidate.id === model)
    : entry.models.find((candidate) => candidate.id === entry.defaultModel) ?? entry.models[0]
  if (!selectedModel) return fallback
  const levels = selectedModel.supportsEffort ? selectedModel.effortLevels : []
  return levels.length
    ? [DEFAULT_EFFORT_OPTION, ...levels.map((level) => ({
        value: level,
        label: level.charAt(0).toUpperCase() + level.slice(1),
      }))]
    : [DEFAULT_EFFORT_OPTION]
}

export default function SettingsPage() {
  useBreadcrumbs([{ label: "Settings" }])
  const {
    settings,
    setAccentColor,
    setPortalName,
    setPortalSubtitle,
    setOperatorName,
    setPortalEmoji,
    setLanguage,
    setNavOrder,
    setAttentionAwareLanding,
    setNotificationPreference,
    resetAll,
  } = useSettings()
  const { theme, setTheme } = useTheme()
  const auth = useAuth()

  const [nameValue, setNameValue] = useState(settings.portalName ?? "")
  const [subtitleValue, setSubtitleValue] = useState(settings.portalSubtitle ?? "")
  const [operatorNameValue, setOperatorNameValue] = useState(settings.operatorName ?? "")
  const [emojiValue, setEmojiValue] = useState(settings.portalEmoji ?? "")
  const [languageValue, setLanguageValue] = useState(settings.language ?? "English")
  const [customHex, setCustomHex] = useState(settings.accentColor ?? "")
  const [showCooEmojiPicker, setShowCooEmojiPicker] = useState(false)

  const { data: modelRegistry } = useModelRegistry()
  const modelOptions = (engine: string, fallback: RegistryOption[]) => {
    const models = modelRegistry?.engines?.[engine]?.models ?? []
    return models.length ? models.map((m) => ({ value: m.id, label: m.label })) : fallback
  }
  const effortOptions = (engine: string, model: string | undefined, fallback: RegistryOption[]) => {
    return registryEffortOptions(modelRegistry, engine, model, fallback)
  }

  const [config, setConfig] = useState<Config>({})
  const [configLoading, setConfigLoading] = useState(true)
  const [configError, setConfigError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<FeedbackState>(null)
  // config.yaml's revision as of the last successful read or write (UPS-A7).
  const [configRevision, setConfigRevision] = useState<string | undefined>(undefined)
  const [configConflict, setConfigConflict] = useState<string | null>(null)
  const [waQr, setWaQr] = useState<string | null>(null)
  const [waStatus, setWaStatus] = useState("unknown")
  const pageVisible = usePageVisibility()
  const { data: orgData } = useOrg()
  const employees = useMemo(
    () => (orgData?.employees ?? []).map((employee) => ({
      name: employee.name,
      displayName: employee.displayName || employee.name,
    })),
    [orgData?.employees],
  )

  useEffect(() => {
    setNameValue(settings.portalName ?? "")
    setSubtitleValue(settings.portalSubtitle ?? "")
    setOperatorNameValue(settings.operatorName ?? "")
    setEmojiValue(settings.portalEmoji ?? "")
    setLanguageValue(settings.language ?? "English")
    setCustomHex(settings.accentColor ?? "")
  }, [
    settings.portalName,
    settings.portalSubtitle,
    settings.operatorName,
    settings.portalEmoji,
    settings.language,
    settings.accentColor,
  ])

  function loadConfig() {
    setConfigLoading(true)
    return getConfigDocument()
      .then((doc) => {
        setConfig(doc.config as Config)
        // The revision this view was built from; sent back on save so a
        // terminal edit made in the meantime is not clobbered (UPS-A7).
        setConfigRevision(doc.revision)
        setConfigConflict(null)
        setConfigError(null)
      })
      .catch((err) => setConfigError(err.message))
      .finally(() => setConfigLoading(false))
  }

  useEffect(() => {
    loadConfig()
  }, [])

  useEffect(() => {
    if (!config.connectors?.whatsapp) return
    if (!pageVisible) return

    let cancelled = false

    async function checkQr() {
      try {
        const statusRes = await fetch("/api/status")
        const status = await statusRes.json()
        const connStatus = status?.connectors?.whatsapp?.status
        if (!cancelled) setWaStatus(connStatus ?? "unknown")

        if (connStatus === "qr_pending") {
          const qrRes = await fetch("/api/connectors/whatsapp/qr")
          const data = await qrRes.json()
          if (!cancelled) setWaQr(data.qr)
        } else if (!cancelled) {
          setWaQr(null)
        }
      } catch {
        // non-fatal
      }
    }

    void checkQr()
    // Fast poll only while a QR scan is pending (codes rotate); once linked
    // (or not yet pending) a slow check is enough to notice state changes.
    const interval = setInterval(() => {
      void checkQr()
    }, waStatus === "qr_pending" ? 10000 : 60000)

    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [config.connectors?.whatsapp, waStatus, pageVisible])

  function updateConfig(path: string[], value: unknown) {
    setConfig((prev) => {
      const next = structuredClone(prev)
      let obj: Record<string, unknown> = next as Record<string, unknown>
      for (let i = 0; i < path.length - 1; i++) {
        if (!obj[path[i]] || typeof obj[path[i]] !== "object") {
          obj[path[i]] = {}
        }
        obj = obj[path[i]] as Record<string, unknown>
      }
      obj[path[path.length - 1]] = value
      return next
    })
  }

  function updateNumberConfig(path: string[], value: string) {
    const trimmed = value.trim()
    updateConfig(path, trimmed ? Number(trimmed) : undefined)
  }

  function handleSave() {
    setSaving(true)
    setFeedback(null)
    setConfigConflict(null)
    putConfigDocument(config as Record<string, unknown>, configRevision)
      .then((result) => {
        // Adopt the revision this write produced, so the page is not stale
        // against its own change.
        setConfigRevision(result.revision)
        setFeedback({ type: "success", message: "Settings saved successfully" })
      })
      .catch((err) => {
        if (err instanceof ConfigConflictError) {
          // No second PUT: retrying is exactly the clobber the guard prevents.
          setConfigConflict(err.message)
          return
        }
        setFeedback({
          type: "error",
          message: `Failed to save: ${err.message}`,
        })
      })
      .finally(() => setSaving(false))
  }

  function handleConflictReload() {
    setFeedback(null)
    void loadConfig()
  }

  return (
    <PageLayout>
      <div className="h-full overflow-y-auto bg-[var(--bg)]">
        <div className="max-w-[640px] mx-auto px-[var(--space-4)] py-[var(--space-6)] pb-[var(--space-12)]">
          <h1 className="text-[length:var(--text-title1)] font-[var(--weight-bold)] tracking-[var(--tracking-tight)] text-[var(--text-primary)] mb-[var(--space-6)]">
            Settings
          </h1>

          <AppearanceSection
            accentColor={settings.accentColor}
            customHex={customHex}
            setAccentColor={setAccentColor}
            setCustomHex={setCustomHex}
            theme={theme}
            setTheme={setTheme}
          />
          <CooEmojiSection
            operatorName={settings.operatorName}
            portalEmoji={settings.portalEmoji}
            showEmojiPicker={showCooEmojiPicker}
            setPortalEmoji={setPortalEmoji}
            setShowEmojiPicker={setShowCooEmojiPicker}
          />
          <BrandingSection
            emojiValue={emojiValue}
            languageValue={languageValue}
            nameValue={nameValue}
            operatorNameValue={operatorNameValue}
            setEmojiValue={setEmojiValue}
            setLanguage={setLanguage}
            setLanguageValue={setLanguageValue}
            setNameValue={setNameValue}
            setOperatorName={setOperatorName}
            setOperatorNameValue={setOperatorNameValue}
            setPortalEmoji={setPortalEmoji}
            setPortalName={setPortalName}
            setPortalSubtitle={setPortalSubtitle}
            setSubtitleValue={setSubtitleValue}
            subtitleValue={subtitleValue}
          />
          <NotificationsSection
            attentionAwareLanding={settings.attentionAwareLanding}
            setAttentionAwareLanding={setAttentionAwareLanding}
            notificationPreferences={settings.notificationPreferences}
            setNotificationPreference={setNotificationPreference}
          />
          <PairingSection
            authState={auth.authState}
            createPairingCode={auth.createPairingCode}
            devices={auth.devices}
            logout={auth.logout}
            unpairDevice={auth.unpairDevice}
          />
          <KeyboardShortcutsSection />

          <ConfigConflictNotice
            message={configConflict}
            onReload={handleConflictReload}
            reloading={configLoading}
          />
          <ConfigFeedback feedback={feedback} />
          <ConfigLoadState configError={configError} configLoading={configLoading} />

          {!configLoading && !configError && (
            <>
              <GatewayWorkspacesSection
                config={config}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <EmailSettingsSection
                config={config}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <EngineConfigurationSection
                config={config}
                effortOptions={effortOptions}
                modelOptions={modelOptions}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <RecoveryFallbacksSection
                config={config}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <BoardWorkerSection
                config={config}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <ManagementDecisionsSection
                config={config.managementDecisions}
                update={(role, rule) => updateConfig(["managementDecisions", role], rule)}
                museModels={modelOptions("muse", [])}
                hrEngine={orgData?.employees.find((employee) => employee.name === "hr-manager")?.engine}
                managerEngine={orgData?.employees.find((employee) => employee.name === "program-manager")?.engine}
              />
              <OrchestrationSection
                config={config}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <SettingsConnectorsSection
                config={config}
                updateConfig={updateConfig}
                waQr={waQr}
                waStatus={waStatus}
                employees={employees}
                Section={Section}
                FieldRow={FieldRow}
                SettingsInput={SettingsInput}
                SettingsSelect={SettingsSelect}
                ToggleSwitch={ToggleSwitch}
              />
              <CronSection
                config={config}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <LoggingSection
                config={config}
                updateConfig={updateConfig}
                updateNumberConfig={updateNumberConfig}
              />
              <SttSettingsSection />
              <ConfigActions
                loadConfig={loadConfig}
                saving={saving}
                onSave={handleSave}
              />
            </>
          )}

          <ResetSection
            resetAll={resetAll}
            navOrderCustomized={settings.navOrder.length > 0}
            resetNavOrder={() => setNavOrder([])}
          />
        </div>
      </div>
    </PageLayout>
  )
}
