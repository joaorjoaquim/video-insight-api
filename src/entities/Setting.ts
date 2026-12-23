import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * A limit or a switch changed without a deploy: a row overrides the environment variable of the same name. Only the
 * names of src/config/pipeline-limits.ts are ever read.
 */
@Entity('settings')
export class SettingEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  key: string;

  @Column({ type: 'text' })
  value: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
