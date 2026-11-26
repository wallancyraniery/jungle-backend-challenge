import { Migration } from '@mikro-orm/migrations';

export class Migration202611250002 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      alter table outbox_message add column lease_token uuid, add column lease_until timestamptz,
        add check ((lease_token is null) = (lease_until is null));
      create table reference_retry (
        transaction_id text primary key references wager_transaction(id),
        wallet_id text not null references wallet(id),
        correlation_id text not null, attempts integer not null default 0 check (attempts >= 0),
        due_at timestamptz not null default (now() + interval '1 second')
      );
      create index reference_due on reference_retry (due_at, transaction_id);
      insert into reference_retry (transaction_id,wallet_id,correlation_id,due_at)
        select id,wallet_id,id,now() from wager_transaction where status='PENDING_REFERENCE';
      create function preserve_transaction_history() returns trigger language plpgsql as $$
      begin raise exception 'transaction history is retained' using errcode='23514'; end $$;
      create trigger preserve_transaction_history before delete or truncate on wager_transaction
        for each statement execute function preserve_transaction_history();
    `);
  }
  override async down(): Promise<void> {
    this.addSql(`
      drop trigger preserve_transaction_history on wager_transaction;
      drop function preserve_transaction_history();
      drop table reference_retry;
      alter table outbox_message drop column lease_token, drop column lease_until;
    `);
  }
}
