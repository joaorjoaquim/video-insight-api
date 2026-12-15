import { FastifyRequest, FastifyReply } from 'fastify';
import {
  getUserByEmail,
  validatePassword,
  burnPasswordCheck,
  createUser,
  createOrUpdateOAuthUser,
  findUserByReferralCode,
} from '../services/user.service';
import {
  getOAuthUrl,
  readOAuthProfile,
  type OAuthProvider,
} from '../services/oauth.service';
import { beginOAuth, endOAuth } from '../lib/oauth-transaction';
import { UserRepository } from '../repositories/user.repository';
import { grantCreditsInternal } from '../services/credit.service';
import { TransactionType } from '../entities/CreditTransaction';
import {
  issueRefreshToken,
  setRefreshCookie,
} from '../services/auth.service';

export async function signupController(
  request: FastifyRequest,
  reply: FastifyReply
) {
  const { email, password, referralCode } = request.body as {
    email: string;
    password: string;
    referralCode?: string;
  };

  try {
    const existingUser = await getUserByEmail(email);
    if (existingUser) {
      return reply.status(409).send({ message: 'User already exists' });
    }

    const name = email.split('@')[0];
    const user = await createUser({ email, password, name });

    if (referralCode) {
      try {
        const referrer = await findUserByReferralCode(referralCode);
        if (referrer && referrer.id !== user.id) {
          await UserRepository.update(user.id as number, { referredByCode: referralCode });
          await grantCreditsInternal(
            user.id as number,
            10,
            'Referral signup bonus',
            'referral_signup',
            undefined,
            TransactionType.REFERRAL_REWARD
          );
          request.log.info(
            { userId: user.id, referredByCode: referralCode },
            'referral_signup_bonus_granted'
          );
        }
      } catch (refErr) {
        request.log.warn({ refErr, referralCode }, 'referral_signup_bonus_failed_silently');
      }
    }

    const accessToken = await reply.jwtSign(
      { userId: user.id, email: user.email },
      { expiresIn: '15m' }
    );

    const refreshToken = await issueRefreshToken(user.id as number);
    setRefreshCookie(reply, refreshToken);

    return reply.status(201).send({ user, accessToken });
  } catch (error) {
    request.log.error(error);
    return reply.status(500).send({ message: 'Internal server error' });
  }
}

export async function loginController(
  request: FastifyRequest,
  reply: FastifyReply
) {
  const { email, password } = request.body as {
    email: string;
    password: string;
  };

  try {
    const user = await getUserByEmail(email);

    if (!user || !user.password) {
      await burnPasswordCheck(password);
      return reply.status(401).send({ message: 'Invalid email or password' });
    }

    const isValid = await validatePassword(user, password);
    if (!isValid) {
      return reply.status(401).send({ message: 'Invalid email or password' });
    }

    const accessToken = await reply.jwtSign(
      { userId: user.id, email: user.email },
      { expiresIn: '15m' }
    );

    const refreshToken = await issueRefreshToken(user.id);
    setRefreshCookie(reply, refreshToken);

    const { password: _, ...userWithoutPassword } = user;
    return reply.send({ user: userWithoutPassword, accessToken });
  } catch (error) {
    request.log.error(error);
    return reply.status(500).send({ message: 'Internal server error' });
  }
}

const CALLBACK_PAGE = () =>
  `${process.env.FRONTEND_URL || 'http://localhost:3000'}/auth/callback`;

/** Every way a provider's sign-in can fail ends on a page of ours, never on an answer made for programs. */
export const oauthFailed = (
  reply: FastifyReply,
  error: 'oauth_failed' | 'email_unverified' = 'oauth_failed'
) => reply.redirect(`${CALLBACK_PAGE()}?error=${error}`);

export async function oauthRedirectController(
  request: FastifyRequest,
  reply: FastifyReply
) {
  const { provider } = request.params as { provider: OAuthProvider };
  return reply.redirect(getOAuthUrl(provider, beginOAuth(reply, provider)));
}

export async function oauthCallbackController(
  request: FastifyRequest,
  reply: FastifyReply
) {
  const { provider } = request.params as { provider: OAuthProvider };
  const { code, state, error } = request.query as Record<
    'code' | 'state' | 'error',
    string | undefined
  >;

  const codeVerifier = endOAuth(request, reply, provider, state);
  if (!codeVerifier) {
    request.log.warn({ provider }, 'oauth_state_rejected');
    return oauthFailed(reply);
  }
  if (error || !code) {
    request.log.info({ provider }, 'oauth_cancelled');
    return oauthFailed(reply);
  }

  const profile = await readOAuthProfile(provider, code, codeVerifier);
  const user = await createOrUpdateOAuthUser(provider, profile);
  if (!user) {
    request.log.warn({ provider }, 'oauth_email_unverified');
    return oauthFailed(reply, 'email_unverified');
  }

  const accessToken = await reply.jwtSign(
    { userId: user.id, email: user.email },
    { expiresIn: '15m' }
  );
  setRefreshCookie(reply, await issueRefreshToken(user.id));
  request.log.info({ userId: user.id, provider }, 'oauth_callback_success');

  return reply.redirect(
    `${CALLBACK_PAGE()}?access_token=${accessToken}&provider=${provider}`
  );
}
