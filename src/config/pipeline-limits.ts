function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : fallback;
}

export const maxVideoMinutes = () => numberFromEnv('MAX_VIDEO_MINUTES', 90);

export const userDailyMinutes = () =>
  numberFromEnv('GEMINI_USER_DAILY_MINUTES', 90);

export const dailyCapMinutes = () =>
  numberFromEnv('GEMINI_DAILY_MINUTES_CAP', 120);

// Analyses a day: the brake on text spending. Per person too, because a failed one is free to ask for again.
export const userDailyAnalyses = () =>
  numberFromEnv('ANALYSIS_USER_DAILY_CAP', 20);

export const dailyAnalyses = () => numberFromEnv('ANALYSIS_DAILY_CAP', 150);
