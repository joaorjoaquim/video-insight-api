import { Column, Entity, PrimaryColumn } from 'typeorm';

/** One counter per rule and subject (src/config/rate-limits.ts). The key is a keyed hash: it names nobody. */
@Entity('rate_limit_hits')
export class RateLimitHitEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  key: string;

  @Column({ type: 'int' })
  hits: number;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;
}
