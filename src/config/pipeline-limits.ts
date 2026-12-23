/** The daily limits a row of the table `settings` may override, each with the highest value accepted there. */
export const LIMIT_MAX = {
  GEMINI_DAILY_MINUTES_CAP: 1440,
  GEMINI_USER_DAILY_MINUTES: 1440,
  ANALYSIS_DAILY_CAP: 2000,
  ANALYSIS_USER_DAILY_CAP: 500,
} as const;
export const LIMIT_NAMES = Object.keys(LIMIT_MAX);
export const SWITCH_NAMES = ['CAPTIONS_ENABLED', 'PAID_FALLBACK_ENABLED'];

// What src/lib/settings.ts last read from the table. An instance serves many requests: the whole set is replaced at
// once, so nobody reads half of it.
let overrides: Record<string, string> = {};

const isLimit = (name: string): name is keyof typeof LIMIT_MAX =>
  LIMIT_NAMES.includes(name);

/**
 * Replaces the overrides and answers the names it ignored: anything outside the two lists, a number that is not
 * digits or passes its ceiling, a switch that is not `true` or `false`. For an ignored name the environment decides.
 */
export function setOverrides(values: Record<string, string>): string[] {
  const accepted: Record<string, string> = {};
  const ignored: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const isValid = isLimit(name)
      ? /^\d+$/.test(value) && Number(value) <= LIMIT_MAX[name]
      : SWITCH_NAMES.includes(name) && (value === 'true' || value === 'false');
    if (isValid) accepted[name] = value;
    else ignored.push(name);
  }
  overrides = accepted;
  return ignored;
}

function numberOf(name: string, fallback: number): number {
  const raw = (overrides[name] ?? process.env[name])?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : fallback;
}

// On unless it says false: a switch nobody set, or set to something else, changes nothing.
const isOn = (name: string): boolean =>
  (overrides[name] ?? process.env[name])?.trim().toLowerCase() !== 'false';

// Not overridable: the web states this number in its sentences, and the two change together.
export const maxVideoMinutes = () => numberOf('MAX_VIDEO_MINUTES', 90);

// At 0 the cap is the switch: Gemini transcribes nothing, and a video ends as DAILY_CAP_REACHED with its refund.
export const userDailyMinutes = () => numberOf('GEMINI_USER_DAILY_MINUTES', 90);

export const dailyCapMinutes = () => numberOf('GEMINI_DAILY_MINUTES_CAP', 120);

// Analyses a day: the brake on text spending. Per person too, because a failed one is free to ask for again.
export const userDailyAnalyses = () => numberOf('ANALYSIS_USER_DAILY_CAP', 20);

export const dailyAnalyses = () => numberOf('ANALYSIS_DAILY_CAP', 150);

/** Off: the captions provider gets no new request. A job it already queued is still checked. */
export const captionsEnabled = () => isOn('CAPTIONS_ENABLED');

/** Off: the analysis never reaches the paid model; when Google's models fail it fails, with its refund. */
export const paidFallbackEnabled = () => isOn('PAID_FALLBACK_ENABLED');
