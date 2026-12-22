export type RateLimitRule = {
  subject: 'ip' | 'user' | 'email';
  max: number;
  windowSeconds: number;
  whenStoreFails: 'allow' | 'refuse';
};

// Counted in Postgres (rate_limit_hits), so every instance sees the same count. The web tells people to wait
// "a minute" after video_user and "an hour" after redeem_user and report_ip: change a window and its sentence together.
export const RATE_LIMITS = {
  login_ip: { subject: 'ip', max: 10, windowSeconds: 60, whenStoreFails: 'allow' },
  login_ip_hour: { subject: 'ip', max: 60, windowSeconds: 3600, whenStoreFails: 'allow' },
  login_email: { subject: 'email', max: 10, windowSeconds: 900, whenStoreFails: 'allow' },
  signup_ip: { subject: 'ip', max: 10, windowSeconds: 3600, whenStoreFails: 'allow' },
  oauth_callback_ip: { subject: 'ip', max: 20, windowSeconds: 600, whenStoreFails: 'allow' },
  refresh_ip: { subject: 'ip', max: 100, windowSeconds: 60, whenStoreFails: 'allow' },
  video_user: { subject: 'user', max: 10, windowSeconds: 60, whenStoreFails: 'allow' },
  redeem_user: { subject: 'user', max: 5, windowSeconds: 3600, whenStoreFails: 'refuse' },
  report_ip: { subject: 'ip', max: 5, windowSeconds: 3600, whenStoreFails: 'allow' },
  share_user: { subject: 'user', max: 60, windowSeconds: 3600, whenStoreFails: 'allow' },
  export_user: { subject: 'user', max: 60, windowSeconds: 60, whenStoreFails: 'allow' },
  delete_user: { subject: 'user', max: 10, windowSeconds: 3600, whenStoreFails: 'allow' },
  admin_ip: { subject: 'ip', max: 10, windowSeconds: 900, whenStoreFails: 'refuse' },
} as const satisfies Record<string, RateLimitRule>;

export type RuleName = keyof typeof RATE_LIMITS;
