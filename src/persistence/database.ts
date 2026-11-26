import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { schemas } from './entities';
import { Migration202611250001 } from './migrations/Migration202611250001';
import { Migration202611250002 } from './migrations/Migration202611250002';

export function connectDatabase() {
  const port = Number(process.env.PGPORT);
  const password = process.env.PGPASSWORD;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !password) {
    throw new Error('Defina PGPORT e PGPASSWORD para o PostgreSQL local do Compose.');
  }
  return MikroORM.init({
    entities: schemas, host: '127.0.0.1', port, dbName: 'jungle_finance', user: 'jungle_local', password,
    pool: { min: 0, max: 5, acquireTimeoutMillis: 5000 },
    driverOptions: { connection: { connectionTimeoutMillis: 3000, query_timeout: 8000 } }, extensions: [Migrator],
    migrations: { migrationsList: [Migration202611250001, Migration202611250002], transactional: true, allOrNothing: true,
      disableForeignKeys: false, snapshot: false, silent: true },
  });
}
