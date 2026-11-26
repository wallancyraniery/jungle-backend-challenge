import 'reflect-metadata';
import { ConnectionException } from '@mikro-orm/core';
import { isLockConflict } from '../application/telemetry';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type ArgumentsHost,
  Body,
  Catch,
  Controller,
  Get,
  Headers,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Module,
  Param,
  Post,
  Query,
  Res,
  type ExceptionFilter,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { identifier, readWager, RequestError } from '../application/contracts';
import { FinanceApplication } from '../application/finance';
import { DomainError, WagerTransactionStatus as Status } from '../domain';
import { LocalQueues, queues } from '../messaging/local-queues';

function correlation(value: unknown): string {
  return value === undefined ? randomUUID() : identifier(value);
}

@Catch()
class ApiErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<ServerResponse>();
    let status = 500;
    let code = 'INTERNAL_ERROR';
    if (error instanceof RequestError) {
      status = error.status;
      code = error.code;
    } else if (error instanceof DomainError) {
      code = error.code;
      status =
        code === 'WALLET_NOT_FOUND'
          ? 404
          : code === 'IDEMPOTENCY_CONFLICT' || code === 'MESSAGE_ID_CONFLICT'
            ? 409
            : 400;
    } else if (error instanceof HttpException) {
      status = error.getStatus();
      code = status === 404 ? 'ROUTE_NOT_FOUND' : 'INVALID_REQUEST';
    } else if (
      error instanceof ConnectionException ||
      isLockConflict(error) ||
      (error instanceof Error &&
        (error.name === 'KnexTimeoutError' ||
          ('code' in error && /^(08|53|57|ECONN|ETIMEDOUT|EPIPE)/.test(String(error.code)))))
    ) {
      status = 503;
      code = 'DEPENDENCY_UNAVAILABLE';
    }
    response.statusCode = status;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ code, correlationId: response.getHeader('x-correlation-id') }));
  }
}

@Controller()
class FinanceController {
  constructor(
    @Inject(FinanceApplication) private readonly app: FinanceApplication,
    @Inject(LocalQueues) private readonly broker: LocalQueues,
  ) {}
  @Post('wallets')
  open(@Body() body: unknown, @Headers('x-correlation-id') correlationId: string) {
    return this.app.open(body, correlationId);
  }
  @Get('wallets/:id')
  wallet(@Param('id') id: string) {
    return this.app.wallet(identifier(id));
  }
  @Get('wallets/:id/ledger')
  ledger(@Param('id') id: string, @Query('cursor') cursor: unknown, @Query('limit') limit: unknown) {
    return this.app.ledger(identifier(id), cursor, limit);
  }
  @Get('wagering/transactions/:id')
  transaction(@Param('id') id: string) {
    return this.app.transaction({ id: identifier(id) });
  }
  @Get('providers/:providerId/wagering/transactions/:externalId')
  byProvider(@Param('providerId') providerId: string, @Param('externalId') externalId: string) {
    return this.app.transaction({ providerId: identifier(providerId), externalTransactionId: identifier(externalId) });
  }
  @Post('wagering/transactions')
  async submit(
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
    @Headers('x-correlation-id') correlationId: string,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const result = await this.app.submit(readWager(body, key), { correlationId });
    response.statusCode =
      result.status === Status.PendingReference
        ? 202
        : result.status === Status.Rejected
          ? 422
          : result.status === Status.Failed
            ? 500
            : 200;
    return result;
  }
  @Post('wallets/:id/reconciliation')
  @HttpCode(200)
  reconciliation(@Param('id') id: string, @Headers('x-correlation-id') correlationId: string) {
    return this.app.reconcile(identifier(id), correlationId);
  }
  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metrics() {
    const [db, queue] = await Promise.allSettled([
      this.app.orm.em.getConnection().execute<{ pending: string; age: string }[]>(
        `select count(*) pending, greatest(0, extract(epoch from now()-min(occurred_at))) age
         from outbox_message where published_at is null`),
      this.broker.attributes(queues.dead),
    ]);
    const gauges: Record<string, number> = {
      outbox_scrape_up: Number(db.status === 'fulfilled'),
      dlq_scrape_up: Number(queue.status === 'fulfilled' && queue.value.ApproximateNumberOfMessages !== undefined),
    };
    if (db.status === 'fulfilled' && db.value[0]) {
      gauges.outbox_pending = Number(db.value[0].pending);
      gauges.outbox_oldest_seconds = Number(db.value[0].age);
    }
    if (queue.status === 'fulfilled' && queue.value.ApproximateNumberOfMessages !== undefined)
      gauges.dlq_visible = Number(queue.value.ApproximateNumberOfMessages);
    return this.app.telemetry.prometheus() + Object.entries(gauges).map(([name, value]) =>
      `# TYPE jungle_${name} gauge\njungle_${name} ${value}\n`).join('');
  }

  @Get('health/live')
  live() {
    return { status: 'live' };
  }
  @Get('health/ready')
  async ready() {
    try {
      await Promise.all([this.app.orm.em.getConnection().execute('select 1'), this.broker.ready()]);
    } catch {
      throw new RequestError('DEPENDENCY_UNAVAILABLE', 503);
    }
    return { status: 'ready' };
  }
}

// O adaptador de IdP poderá validar o bearer e vinculá-lo ao provedor e ao recurso solicitados.
export interface HttpIdentityPort {
  authorize(request: IncomingMessage & { params: Record<string, string>; body?: unknown }): Promise<void>;
}
const localAccess: HttpIdentityPort = { async authorize() {} };

export async function startHttp(
  finance: FinanceApplication,
  broker: LocalQueues,
  port: number,
  identity = localAccess,
) {
  @Module({
    controllers: [FinanceController],
    providers: [
      { provide: FinanceApplication, useValue: finance },
      { provide: LocalQueues, useValue: broker },
    ],
  })
  class LocalModule {}
  const server = await NestFactory.create(LocalModule, { logger: false, abortOnError: false });
  server.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    try {
      const id = correlation(req.headers['x-correlation-id']);
      req.headers['x-correlation-id'] = id;
      res.setHeader('x-correlation-id', id);
      next();
    } catch {
      res
        .writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ code: 'INVALID_CORRELATION_ID' }));
    }
  });
  server.useGlobalGuards({
    async canActivate(context) {
      const handler = context.getHandler();
      if (handler !== FinanceController.prototype.live && handler !== FinanceController.prototype.ready) {
        await identity.authorize(context.switchToHttp().getRequest());
      }
      return true;
    },
  });
  server.useGlobalFilters(new ApiErrors());
  await server.listen(port, '127.0.0.1');
  return server;
}
