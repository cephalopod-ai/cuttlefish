import { z } from "zod";
import type { CohortOptions } from "./metrics.js";

const fields = ["cutoff", "offset", "limit"] as const;
type Filters = Partial<Record<typeof fields[number], string>>;

/** Shared CLI and HTTP boundary. Never silently reset a malformed page to the latest cohort. */
export function parseCohortOptions(input: URLSearchParams | Filters, customLog?: string): CohortOptions {
  const page: CohortOptions = {};
  for (const field of fields) {
    const value = input instanceof URLSearchParams ? input.get(field) : input[field];
    if (value == null) continue;
    if (customLog) throw new Error("Task filters require the default telemetry log");
    if (input instanceof URLSearchParams && input.getAll(field).length > 1) throw new Error(`Duplicate ${field}`);
    if (field === "cutoff") {
      if (!z.string().datetime().safeParse(value).success) throw new Error("cutoff must be a UTC ISO timestamp");
      page.cutoff = new Date(value).toISOString();
    } else {
      const count = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(count)) throw new Error(`${field} must be a nonnegative safe integer`);
      if (field === "limit" && (count < 1 || count > 250)) throw new Error("limit must be between 1 and 250");
      page[field] = count;
    }
  }
  return page;
}
