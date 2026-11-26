import { connectDatabase } from '../src/persistence/database';
const action = process.argv[2];
if (action !== 'up' && action !== 'down') throw new Error('Use migrate up ou migrate down.');
const orm = await connectDatabase();
try {
  await orm.migrator[action]();
} finally {
  await orm.close(true);
}
