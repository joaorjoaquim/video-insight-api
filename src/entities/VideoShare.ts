import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { VideoEntity } from './Video';

/** A public link to a summary. It is open while `revokedAt` and the video say so; a closed one never opens again. */
@Entity('video_shares')
@Index(['videoId'], { unique: true, where: '"revokedAt" IS NULL' })
export class VideoShareEntity {
  @PrimaryColumn({ type: 'varchar', length: 16 })
  id: string;

  @ManyToOne(() => VideoEntity, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'videoId' })
  video: VideoEntity | null;

  @Column({ type: 'int', nullable: true })
  videoId: number | null;

  @Index()
  @Column({ type: 'text' })
  youtubeId: string;

  @Column({ type: 'text' })
  channelName: string;

  @Column({ type: 'text', nullable: true })
  channelUrl: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  /** Taken down: nobody may open a link for this YouTube video again. */
  @Column({ type: 'boolean', default: false })
  blocked: boolean;
}
