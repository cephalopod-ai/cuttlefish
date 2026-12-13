import { expect, it } from "vitest";
import type { Session } from "../../shared/types.js";
import { sampledStaffing } from "../project-assessment.js";

it("bounds staffing signals, anonymizes assignments, and preserves unknown usage", () => {
  const sessions = Array.from({ length: 40 }, (_, i) => ({
    employee: ["private-name", "colleague", "private-name", null][i],
    lastContextTokens: [35, 0, null, -1][i], promptExcerpt: "private", cwd: "/private",
  } as Session));
  const staffing = sampledStaffing(sessions);
  expect(staffing).toHaveLength(35);
  expect(staffing.slice(0, 4)).toEqual([
    { staffSlot: 1, lastContextTokens: 35 }, { staffSlot: 2, lastContextTokens: 0 },
    { staffSlot: 1, lastContextTokens: null }, { staffSlot: null, lastContextTokens: null },
  ]);
  expect(JSON.stringify(staffing)).not.toContain("private");
});
