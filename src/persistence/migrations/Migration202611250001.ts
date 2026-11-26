import { Migration } from '@mikro-orm/migrations';
import up from './001-up.sql' with { type: 'text' };
import down from './001-down.sql' with { type: 'text' };

export class Migration202611250001 extends Migration {
  override async up(): Promise<void> { this.addSql(up); }
  override async down(): Promise<void> { this.addSql(down); }
}
