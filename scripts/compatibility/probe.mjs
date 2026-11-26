import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { EntitySchema } from '@mikro-orm/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql';
import { SQSClient, GetQueueUrlCommand } from '@aws-sdk/client-sqs';

const schema = new EntitySchema({
  name: 'CompatibilityProbe',
  properties: { id: { type: 'integer', primary: true } },
});
class ProbeModule {}
Module({
  imports: [MikroOrmModule.forRoot({
    driver: PostgreSqlDriver,
    dbName: 'probe',
    entities: [schema],
    connect: false,
    registerRequestContext: false,
  })],
})(ProbeModule);

const app = await NestFactory.createApplicationContext(ProbeModule, { logger: false, abortOnError: false });
const sqs = new SQSClient({ region: 'us-east-1' });
try {
  const sql = await app.get(MikroORM).schema.getCreateSchemaSQL({ wrap: false });
  if (!sql.includes('create table "compatibility_probe"')) throw new Error(sql);
  const command = new GetQueueUrlCommand({ QueueName: 'probe.fifo' });
  if (await sqs.config.region() !== 'us-east-1' || command.input.QueueName !== 'probe.fifo') {
    throw new Error('Falha ao construir o comando SQS');
  }
  for (const name of ['@nestjs/core', '@mikro-orm/nestjs', '@mikro-orm/postgresql', '@aws-sdk/client-sqs']) {
    const manifest = new URL(`./node_modules/${name}/package.json`, import.meta.url);
    console.log(name, JSON.parse(readFileSync(manifest, 'utf8')).version);
  }
  console.log('Contexto Nest, DDL PostgreSQL offline e comando SQS verificados.');
} finally {
  sqs.destroy();
  await app.close();
}
