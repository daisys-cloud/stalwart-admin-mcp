// Out-of-office replies via the standard JMAP VacationResponse object of an account.

/** Accepts YYYY-MM-DD (start or end of that day, UTC) or an ISO 8601 date-time; returns a JMAP UTCDate. */
export function toUtcDate(input: string, endOfDay: boolean): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) return `${input}T${endOfDay ? "23:59:59" : "00:00:00"}Z`;
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) throw new Error(`${input} is not a valid date (use YYYY-MM-DD or an ISO 8601 date-time)`);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function describePeriod(from: string | null, to: string | null) {
  if (from && to) return `from ${from} until ${to}`;
  if (from) return `from ${from} until switched off`;
  if (to) return `now until ${to}`;
  return "now until switched off";
}
