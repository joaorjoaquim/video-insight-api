import { randomBytes } from 'crypto';
import { connectionSource } from '../config/db.config';
import { UserRepository } from '../repositories/user.repository';
import { UserEntity } from '../entities/User';
import bcrypt from 'bcrypt';
import logger from '../config/logger';
import { revokeAllForUser } from './auth.service';
import type { OAuthProfile, OAuthProvider } from './oauth.service';

const BCRYPT_ROUNDS = 10;

let dummyHash: Promise<string> | undefined;

// Spends one bcrypt comparison when there is no stored hash to check, so a login for an unknown e-mail or
// an OAuth-only account costs the same as a wrong password. The hash is of a value nobody keeps.
export async function burnPasswordCheck(password: string): Promise<void> {
  if (!dummyHash) dummyHash = bcrypt.hash(randomBytes(32).toString('hex'), BCRYPT_ROUNDS);
  await bcrypt.compare(password, await dummyHash);
}

function generateReferralCode(): string {
  return randomBytes(4).toString('hex');
}

export async function createUser(
  userData: Partial<UserEntity>
): Promise<Partial<UserEntity>> {
  if (userData.password) {
    userData.password = await bcrypt.hash(userData.password, BCRYPT_ROUNDS);
  }

  const referralCode = generateReferralCode();
  const user = UserRepository.create({
    ...userData,
    credits: 100,
    referralCode,
  });

  const savedUser = await UserRepository.save(user);
  logger.info({ userId: savedUser.id, referralCode }, 'user_created');

  const { password, ...userWithoutPassword } = savedUser;
  return userWithoutPassword;
}

/**
 * The account of somebody coming from a provider: the one that provider already opens, or the one with the same e-mail,
 * or a new one. Null when it would take the e-mail and the provider does not say it was confirmed: anybody can type
 * somebody else's address there.
 */
export async function createOrUpdateOAuthUser(
  provider: OAuthProvider,
  profile: OAuthProfile
): Promise<Partial<UserEntity> | null> {
  const { providerId, email, emailVerified, name, avatarUrl } = profile;
  let user = await UserRepository.findOne({ where: { providerId, provider } });
  let hadPassword = false;

  if (!user) {
    if (!email || !emailVerified) return null;
    user =
      (await UserRepository.findOne({ where: { email } })) ??
      UserRepository.create({ email, password: null, credits: 100 });
    user.provider = provider;
    user.providerId = providerId;
    // Whoever chose that password never proved the e-mail is theirs, and now its owner is here.
    hadPassword = !!user.password;
    user.password = null;
  }

  user.name = name;
  user.avatarUrl = avatarUrl;
  if (profile.githubUsername) user.githubUsername = profile.githubUsername;
  if (profile.githubId) user.githubId = profile.githubId;
  if (!user.referralCode) user.referralCode = generateReferralCode();

  const savedUser = await connectionSource.transaction(async (manager) => {
    if (user.id) {
      // `save` writes every column that differs from the row, and these may have moved since it was read above.
      const [current] = await manager.query(
        `SELECT credits, "referredByCode", "referralRewardGranted", "referralCreditsEarned"
           FROM users WHERE id = $1 FOR UPDATE`,
        [user.id]
      );
      if (!current) return null;
      user.credits = current.credits;
      user.referredByCode = current.referredByCode;
      user.referralRewardGranted = current.referralRewardGranted;
      user.referralCreditsEarned = current.referralCreditsEarned;
    }
    if (hadPassword) {
      await revokeAllForUser(manager, user.id);
      logger.warn({ userId: user.id, provider }, 'unproven_password_dropped');
    }
    return manager.save(user);
  });
  // Deleted between the two reads: saving would have brought the old account back.
  if (!savedUser) return createOrUpdateOAuthUser(provider, profile);
  logger.info({ userId: savedUser.id, provider }, 'oauth_user_upserted');

  const { password, ...userWithoutPassword } = savedUser;
  return userWithoutPassword;
}

export async function getUserById(
  id: number
): Promise<Partial<UserEntity> | null> {
  const user = await UserRepository.findOne({ where: { id } });

  if (!user) {
    return null;
  }

  const { password, ...userWithoutPassword } = user;
  return userWithoutPassword;
}

export async function getUserByEmail(
  email: string
): Promise<UserEntity | null> {
  return await UserRepository.findOne({ where: { email } });
}

export async function validatePassword(
  user: UserEntity,
  password: string
): Promise<boolean> {
  return await bcrypt.compare(password, user.password);
}

export async function findUserByReferralCode(
  code: string
): Promise<UserEntity | null> {
  return UserRepository.findOne({ where: { referralCode: code } });
}

export async function ensureReferralCode(userId: number): Promise<string> {
  const user = await UserRepository.findOne({ where: { id: userId } });
  if (!user) throw new Error('User not found');
  if (user.referralCode) return user.referralCode;

  const code = generateReferralCode();
  await UserRepository.update(userId, { referralCode: code });
  logger.info({ userId, referralCode: code }, 'referral_code_generated');
  return code;
}

export async function countReferrals(referralCode: string): Promise<number> {
  return UserRepository.count({ where: { referredByCode: referralCode } });
}
