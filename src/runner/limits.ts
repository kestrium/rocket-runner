// Usage limits: telling a plan limit that resets from any other failure, and working out when to go on.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const MAX_WAITS = 12; // in a row, without a finished turn between them

/** The words Claude Code and Codex use for a plan limit. A spend cap or a busy server does not reset like one. */
export function isLimit(text: string): boolean {
  if (/not your usage limit/i.test(text)) return false;
  const plan = text.replace(/\bspend limit\b/gi, "");
  if (/\bresets?\b/i.test(plan) && /\blimit\b/i.test(plan) && /hit your|reached/i.test(plan)) return true;
  if (/spend limit|usage credits/i.test(text)) return false;
  return /you.ve (?:hit|reached) your (?:[\w.]+ ){0,3}limit\b/i.test(text) || /\busage limit (?:has been )?reached\b/i.test(text);
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const UNITS: Record<string, number> = { d: DAY, h: HOUR, m: MIN, s: 1000 };

/** The reset time in a limit message, read in this computer's time zone. */
export function resetTime(text: string, now: number): number | undefined {
  const epoch = /\|(\d{10}|\d{13})\b/.exec(text)?.[1];
  if (epoch) return epoch.length === 10 ? Number(epoch) * 1000 : Number(epoch);
  const span = /\bin ((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\b[\s,and]*)+)/i.exec(text)?.[1];
  if (span) return [...span.matchAll(/(\d+)\s*([dhms])/gi)].reduce((t, m) => t + Number(m[1]) * UNITS[m[2]!.toLowerCase()]!, now);
  const at = /\b(?:resets?|try again)\b(?:\s+(?:at|on))?\s+(.{3,60})/i.exec(text)?.[1];
  if (!at) return undefined;
  const clock = /(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b/i.exec(at);
  const d = new Date(now);
  d.setHours(clock ? (Number(clock[1]) % 12) + (clock[3]!.toLowerCase() === "p" ? 12 : 0) : 0, Number(clock?.[2] ?? 0), 0, 0);
  const month = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})\b/i.exec(at);
  if (month) {
    d.setMonth(MONTHS.indexOf(month[1]!.toLowerCase()), Number(month[2]));
    if (d.getTime() < now - DAY) d.setFullYear(d.getFullYear() + 1);
    return d.getTime();
  }
  const day = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/i.exec(at)?.[1];
  if (day) d.setDate(d.getDate() + ((DAYS.indexOf(day.toLowerCase()) - d.getDay() + 7) % 7));
  else if (!clock) return undefined;
  if (d.getTime() <= now) d.setDate(d.getDate() + (day ? 7 : 1));
  return d.getTime();
}

/** When to go on: a little after the reset, at least five minutes and at most eight days from now. */
export function resumeAt(now: number, text: string, known?: number): number {
  const reset = known ?? resetTime(text, now);
  return reset === undefined ? now + 30 * MIN : now + Math.min(8 * DAY, Math.max(5 * MIN, reset + 2 * MIN - now));
}
