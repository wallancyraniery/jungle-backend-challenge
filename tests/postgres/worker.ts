import { connectDatabase } from '../../src/persistence/database';
import { FinancialStore } from '../../src/persistence/financial-store';
import { betInput, context } from './fixtures';

const [walletId, externalId] = process.argv.slice(2);
if (!walletId || !externalId) throw new Error('Informe carteira e operação de teste.');
const orm = await connectDatabase();
try {
  console.log('ready');
  await Bun.stdin.text();
  const result = await new FinancialStore(orm).submit(betInput(walletId, externalId), context);
  console.log(result.transaction.state.status, result.replay);
} finally {
  await orm.close(true);
}
