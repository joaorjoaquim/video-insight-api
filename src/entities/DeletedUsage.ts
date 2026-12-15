import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** What an account had used of the day's paid budget when it was deleted. It says nothing about whose it was. */
@Entity('deleted_usage')
export class DeletedUsageEntity {
  @PrimaryGeneratedColumn({ type: 'int' })
  id: number;

  @Column({ type: 'int' })
  seconds: number;

  @Column({ type: 'int' })
  analyses: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;
}
