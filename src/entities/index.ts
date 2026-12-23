import { CreditTransactionEntity } from './CreditTransaction';
import { DeletedUsageEntity } from './DeletedUsage';
import { PromoCodeEntity } from './PromoCode';
import { PromoCodeRedemptionEntity } from './PromoCodeRedemption';
import { RateLimitHitEntity } from './RateLimitHit';
import { RefreshTokenEntity } from './RefreshToken';
import { SettingEntity } from './Setting';
import { ShareReportEntity } from './ShareReport';
import { UserEntity } from './User';
import { VideoEntity } from './Video';
import { VideoProcessingLogEntity } from './VideoProcessingLog';
import { VideoShareEntity } from './VideoShare';

// Named one by one: Vercel packs only what is imported, so a table found by a file pattern exists here and not there.
export const entities = [
  CreditTransactionEntity,
  DeletedUsageEntity,
  PromoCodeEntity,
  PromoCodeRedemptionEntity,
  RateLimitHitEntity,
  RefreshTokenEntity,
  SettingEntity,
  ShareReportEntity,
  UserEntity,
  VideoEntity,
  VideoProcessingLogEntity,
  VideoShareEntity,
];
