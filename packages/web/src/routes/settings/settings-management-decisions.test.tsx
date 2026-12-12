import { fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it } from "vitest"
import { CLEF_MODELS, type ManagementDecisionsConfig } from "@cuttlefish/contracts"
import { ManagementDecisionsSection } from "./settings-management-decisions"

function Draft() {
  const [config, setConfig] = useState<ManagementDecisionsConfig>({})
  return <ManagementDecisionsSection
    config={config}
    update={(role, rule) => setConfig((previous) => ({ ...previous, [role]: rule }))}
    museModels={[{ value: "muse-fixture", label: "Fixture Muse model" }]}
    hrEngine="muse"
  />
}

describe("Management assessment settings", () => {
  it("starts opted out and keeps provider roles valid as options change", () => {
    render(<Draft />)
    const hrMode = screen.getByLabelText("HR mode") as HTMLSelectElement
    expect(hrMode.value).toBe("existing")
    expect(screen.queryByLabelText("HR primary provider")).toBeNull()

    fireEvent.change(hrMode, { target: { value: "compare" } })
    expect((screen.getByLabelText("HR primary model") as HTMLSelectElement).value).toBe(CLEF_MODELS[0])
    expect((screen.getByLabelText("HR secondary provider") as HTMLSelectElement).value).toBe("muse")
    fireEvent.change(screen.getByLabelText("HR primary provider"), { target: { value: "muse" } })
    fireEvent.change(screen.getByLabelText("HR primary model"), { target: { value: "muse-fixture" } })
    expect((screen.getByLabelText("HR primary model") as HTMLSelectElement).value).toBe("muse-fixture")
    expect((screen.getByLabelText("HR secondary provider") as HTMLSelectElement).value).toBe("clef")

    fireEvent.change(hrMode, { target: { value: "deterministic" } })
    expect(screen.queryByLabelText("HR primary provider")).toBeNull()
  })
})
