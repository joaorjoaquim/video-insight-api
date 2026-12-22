import { createHash, createHmac, randomBytes } from 'crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requireJwtSecret } from '../config/jwt-secret';
import type { OAuthProvider } from '../services/oauth.service';
import { secureCompare } from './secure-compare';

const LIFETIME_SECONDS = 10 * 60;

interface OAuthTransaction {
  provider: OAuthProvider;
  state: string;
  verifier: string;
  expiresAt: number;
}

// Ties a sign-in to the browser that started it. No Domain: only this API may read it. SameSite=Lax because the
// provider sends the person back with a link of its own.
function cookie() {
  const secure = (process.env.FRONTEND_URL ?? '').startsWith('https://');
  return {
    name: secure ? '__Host-sv_oauth' : 'sv_oauth',
    options: { httpOnly: true, secure, sameSite: 'lax', path: '/' } as const,
  };
}

/** Whether this browser has a sign-in in progress. Says nothing about it being valid: `endOAuth` decides that. */
export const hasOAuthTransaction = (request: FastifyRequest): boolean =>
  Boolean(request.cookies?.[cookie().name]);

// A key of its own: the same secret signs the access tokens, and neither may pass for the other.
function sign(payload: string): string {
  const key = createHmac('sha256', requireJwtSecret())
    .update('oauth-transaction')
    .digest();
  return createHmac('sha256', key).update(payload).digest('base64url');
}

const random = () => randomBytes(32).toString('base64url');

/** Starts a sign-in: keeps its secrets in a cookie and returns what goes to the provider. */
export function beginOAuth(
  reply: FastifyReply,
  provider: OAuthProvider
): { state: string; codeChallenge: string } {
  const transaction: OAuthTransaction = {
    provider,
    state: random(),
    verifier: random(),
    expiresAt: Date.now() + LIFETIME_SECONDS * 1000,
  };
  const payload = Buffer.from(JSON.stringify(transaction)).toString('base64url');
  const { name, options } = cookie();
  reply.setCookie(name, `${payload}.${sign(payload)}`, {
    ...options,
    maxAge: LIFETIME_SECONDS,
  });
  return {
    state: transaction.state,
    codeChallenge: createHash('sha256')
      .update(transaction.verifier)
      .digest('base64url'),
  };
}

/**
 * Ends the sign-in this browser started. Returns the verifier to exchange the code with, or null when the answer is
 * not for this browser, this provider or this moment. The cookie serves once, but an answer to an older tab leaves it:
 * the newer tab is still at the provider's page.
 */
export function endOAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  provider: OAuthProvider,
  state: string | undefined
): string | null {
  const { name, options } = cookie();
  const [payload = '', signature] = (request.cookies[name] ?? '').split('.');
  const transaction: OAuthTransaction | null = secureCompare(
    signature,
    sign(payload)
  )
    ? JSON.parse(Buffer.from(payload, 'base64url').toString())
    : null;
  const isLive = !!transaction && transaction.expiresAt > Date.now();
  const isThisOne =
    isLive &&
    transaction.provider === provider &&
    secureCompare(transaction.state, state);

  if (isThisOne || !isLive) reply.clearCookie(name, options);
  return isThisOne ? transaction.verifier : null;
}
