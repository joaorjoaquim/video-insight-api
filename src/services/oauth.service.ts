export type OAuthProvider = 'google' | 'discord' | 'github';

export interface OAuthProfile {
  providerId: string;
  name: string;
  avatarUrl?: string;
  email: string | null;
  /** Whether the provider says it has confirmed that the e-mail is theirs. */
  emailVerified: boolean;
  githubUsername?: string;
  githubId?: string;
}

interface ProviderConfig {
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  readProfile: (accessToken: string) => Promise<OAuthProfile>;
}

// A provider that hangs must not hold the sign-in for the whole life of the function.
const ANSWER_LIMIT_MS = 10_000;

async function getJson<T>(
  url: string,
  accessToken: string,
  headers: Record<string, string> = {}
): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}`, ...headers },
    signal: AbortSignal.timeout(ANSWER_LIMIT_MS),
  });
  if (!response.ok) {
    throw new Error(`Profile request answered ${response.status}`);
  }
  return response.json() as Promise<T>;
}

const GITHUB_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};

const PROVIDERS: Record<OAuthProvider, ProviderConfig> = {
  google: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    async readProfile(accessToken) {
      const user = await getJson<{
        id: string;
        email?: string;
        verified_email?: boolean;
        name: string;
        picture?: string;
      }>('https://www.googleapis.com/oauth2/v2/userinfo', accessToken);
      return {
        providerId: user.id,
        name: user.name,
        avatarUrl: user.picture,
        email: user.email ?? null,
        emailVerified: user.verified_email === true,
      };
    },
  },
  discord: {
    authorizeUrl: 'https://discord.com/api/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    scope: 'identify email',
    async readProfile(accessToken) {
      const user = await getJson<{
        id: string;
        username: string;
        avatar?: string | null;
        email?: string | null;
        verified?: boolean;
      }>('https://discord.com/api/users/@me', accessToken);
      return {
        providerId: user.id,
        name: user.username,
        avatarUrl: user.avatar
          ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
          : undefined,
        email: user.email ?? null,
        emailVerified: user.verified === true,
      };
    },
  },
  github: {
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    async readProfile(accessToken) {
      const [user, emails] = await Promise.all([
        getJson<{
          id: number;
          login: string;
          name: string | null;
          avatar_url?: string;
        }>('https://api.github.com/user', accessToken, GITHUB_HEADERS),
        // The e-mail in the profile is whatever the person typed there; only this list says what was confirmed.
        getJson<Array<{ email: string; primary: boolean; verified: boolean }>>(
          'https://api.github.com/user/emails',
          accessToken,
          GITHUB_HEADERS
        ),
      ]);
      const confirmed = emails.find((entry) => entry.primary && entry.verified);
      return {
        providerId: String(user.id),
        name: user.name || user.login,
        avatarUrl: user.avatar_url,
        email: confirmed?.email ?? null,
        emailVerified: !!confirmed,
        githubUsername: user.login,
        githubId: String(user.id),
      };
    },
  },
};

function credentials(provider: OAuthProvider) {
  const prefix = provider.toUpperCase();
  const clientId = process.env[`${prefix}_CLIENT_ID`];
  const clientSecret = process.env[`${prefix}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) {
    throw new Error(`${prefix}_CLIENT_ID and _SECRET are not configured`);
  }
  return { clientId, clientSecret };
}

const redirectUri = (provider: OAuthProvider) =>
  `${process.env.OAUTH_REDIRECT_BASE_URL || 'https://api.summaryvideos.com/auth/callback'}/${provider}`;

export function getOAuthUrl(
  provider: OAuthProvider,
  { state, codeChallenge }: { state: string; codeChallenge: string }
): string {
  const { authorizeUrl, scope } = PROVIDERS[provider];
  const params = new URLSearchParams({
    client_id: credentials(provider).clientId,
    redirect_uri: redirectUri(provider),
    response_type: 'code',
    scope,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${authorizeUrl}?${params}`;
}

export async function readOAuthProfile(
  provider: OAuthProvider,
  code: string,
  codeVerifier: string
): Promise<OAuthProfile> {
  const { tokenUrl, readProfile } = PROVIDERS[provider];
  const { clientId, clientSecret } = credentials(provider);

  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri(provider),
    }),
    signal: AbortSignal.timeout(ANSWER_LIMIT_MS),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok || !answer.access_token) {
    throw new Error(
      `Token exchange answered ${response.status} ${answer.error ?? ''}`.trim()
    );
  }
  return readProfile(answer.access_token);
}
