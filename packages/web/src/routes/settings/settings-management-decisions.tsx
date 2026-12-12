import {
  CLEF_MODELS,
  MANAGEMENT_DECISION_DEFAULTS,
  type DecisionPolicy,
  type DecisionRole,
  type DecisionTarget,
  type ManagementDecisionsConfig,
} from "@cuttlefish/contracts"
import { FieldHint, FieldRow, Section, SettingsInput, SettingsSelect } from "./settings-fields"

type Option = { value: string; label: string }
type ProviderPolicy = Extract<DecisionPolicy, { primary: DecisionTarget }>

const modeOptions = [
  { value: "existing", label: "Existing engine" },
  { value: "shadow", label: "Shadow existing critique" },
  { value: "advisory", label: "Structured advisory" },
  { value: "compare", label: "Compare providers" },
  { value: "deterministic", label: "Deterministic only" },
]

const providerOptions = [
  { value: "clef", label: "Cloudflare Clef" },
  { value: "muse", label: "Meta Muse (automatic assessment unqualified)" },
] as const

function alternate(provider: DecisionTarget["provider"]): DecisionTarget {
  return { provider: provider === "clef" ? "muse" : "clef" }
}

function changeMode(policy: DecisionPolicy, mode: DecisionPolicy["mode"]): DecisionPolicy {
  if (mode === "existing" || mode === "deterministic") return { mode }
  const previous = "primary" in policy ? policy : undefined
  const primary = previous?.primary ?? { provider: "clef" as const }
  const secondary = previous?.secondary ?? (mode === "compare" ? alternate(primary.provider) : undefined)
  return { ...previous, mode, primary, secondary }
}

function TargetModel({ label, target, museModels, onChange }: {
  label: string
  target: DecisionTarget
  museModels: Option[]
  onChange: (target: DecisionTarget) => void
}) {
  if (target.provider === "clef") {
    const options = CLEF_MODELS.map((model) => ({ value: model, label: model.split("/").at(-1) ?? model }))
    return (
      <FieldRow label={label}>
        <SettingsSelect value={target.model ?? CLEF_MODELS[0]} options={options}
          onChange={(value) => onChange({ provider: "clef", model: CLEF_MODELS.find((model) => model === value) })} />
      </FieldRow>
    )
  }
  const options = [{ value: "", label: "Engine default" }, ...museModels]
  if (target.model && !options.some((option) => option.value === target.model)) {
    options.push({ value: target.model, label: target.model })
  }
  return (
    <FieldRow label={label}>
      <SettingsSelect value={target.model ?? ""} options={options}
        onChange={(model) => onChange({ provider: "muse", model: model || undefined })} />
    </FieldRow>
  )
}

function ProviderFields({ roleLabel, policy, museModels, update }: {
  roleLabel: string
  policy: ProviderPolicy
  museModels: Option[]
  update: (policy: DecisionPolicy) => void
}) {
  const backup = alternate(policy.primary.provider)
  const backupOption = providerOptions.find((option) => option.value === backup.provider)!
  return (
    <>
      <FieldRow label={roleLabel + " primary provider"}>
        <SettingsSelect value={policy.primary.provider} options={providerOptions} onChange={(provider) => {
          const primary: DecisionTarget = provider === "muse" ? { provider: "muse" } : { provider: "clef" }
          update({ ...policy, primary, secondary: policy.secondary ? alternate(primary.provider) : undefined })
        }} />
      </FieldRow>
      <TargetModel label={roleLabel + " primary model"} target={policy.primary} museModels={museModels}
        onChange={(primary) => update({ ...policy, primary })} />
      <FieldRow label={roleLabel + " secondary provider"}>
        <SettingsSelect value={policy.secondary?.provider ?? ""}
          options={policy.mode === "compare" ? [backupOption] : [{ value: "", label: "None" }, backupOption]}
          onChange={(provider) => update({ ...policy, secondary: provider ? backup : undefined })} />
      </FieldRow>
      {policy.secondary ? (
        <TargetModel label={roleLabel + " secondary model"} target={policy.secondary} museModels={museModels}
          onChange={(secondary) => update({ ...policy, secondary })} />
      ) : null}
      {([
        ["timeoutMs", "deadline (ms)"],
        ["minProbability", "minimum probability"],
        ["maxAttemptsPerHour", "attempts per hour"],
      ] as const).map(([key, label]) => (
        <FieldRow key={key} label={roleLabel + " " + label}>
          <SettingsInput type="number" placeholder={String(MANAGEMENT_DECISION_DEFAULTS[key])} value={String(policy[key] ?? "")}
            onChange={(value) => update({ ...policy, [key]: value ? Number(value) : undefined })} />
        </FieldRow>
      ))}
    </>
  )
}

export function ManagementDecisionsSection({ config, update, museModels, hrEngine, managerEngine }: {
  config?: ManagementDecisionsConfig
  update: (role: DecisionRole, policy: DecisionPolicy) => void
  museModels: Option[]
  hrEngine?: string
  managerEngine?: string
}) {
  return (
    <Section title="Management assessments">
      <FieldHint>Clef assessments send selected organization or project metadata to Cloudflare Workers AI.</FieldHint>
      {([
        ["hr", "HR", hrEngine],
        ["programManager", "Program Manager", managerEngine],
      ] as const).map(([role, label, engine]) => {
        const policy = config?.[role] ?? { mode: "existing" as const }
        return (
          <div key={role} className="mt-3 border-t pt-2">
            <FieldRow label={label + " mode"}>
              <SettingsSelect value={policy.mode} options={modeOptions.filter((value) => role === "hr" || value.value !== "shadow")}
                onChange={(mode) => update(role, changeMode(policy, mode as DecisionPolicy["mode"]))} />
            </FieldRow>
            {engine ? <FieldHint>{label} generative engine in Org is {engine}.</FieldHint> : null}
            {"primary" in policy ? <ProviderFields roleLabel={label} policy={policy} museModels={museModels}
              update={(rule) => update(role, rule)} /> : null}
          </div>
        )
      })}
    </Section>
  )
}
