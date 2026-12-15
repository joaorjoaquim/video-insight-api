function minutesFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : fallback;
}

export const maxVideoMinutes = () => minutesFromEnv('MAX_VIDEO_MINUTES', 90);

export const userDailyMinutes = () =>
  minutesFromEnv('GEMINI_USER_DAILY_MINUTES', 90);

export const dailyCapMinutes = () =>
  minutesFromEnv('GEMINI_DAILY_MINUTES_CAP', 120);
