import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** What a visitor says about a public link. It outlives the link, and keeps nothing about who sent it. */
@Entity('share_reports')
@Index(['shareId', 'createdAt'])
export class ShareReportEntity {
  @PrimaryGeneratedColumn({ type: 'int' })
  id: number;

  @Column({ type: 'varchar', length: 16 })
  shareId: string;

  @Column({ type: 'varchar', length: 16 })
  reason: string;

  @Column({ type: 'text' })
  message: string;

  @Column({ type: 'text', nullable: true })
  contact: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;
}
