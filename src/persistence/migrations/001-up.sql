CREATE DOMAIN financial_amount AS numeric
  CHECK (VALUE >= 0 AND VALUE < 1e30 AND scale(VALUE) = 2);
CREATE DOMAIN identity_text AS text CHECK (btrim(VALUE) <> '');
CREATE DOMAIN currency_code AS text CHECK (VALUE ~ '^[A-Z]{3}$');

CREATE TABLE wallet (
  id identity_text PRIMARY KEY,
  player_id identity_text NOT NULL,
  currency currency_code NOT NULL,
  balance financial_amount NOT NULL,
  version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (player_id, currency)
);

CREATE TABLE wager_transaction (
  id identity_text PRIMARY KEY,
  wallet_id identity_text NOT NULL REFERENCES wallet,
  player_id identity_text NOT NULL,
  provider_id identity_text NOT NULL,
  external_transaction_id identity_text NOT NULL,
  idempotency_key identity_text NOT NULL UNIQUE,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  round_id identity_text NOT NULL,
  game_id identity_text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
  amount financial_amount NOT NULL,
  currency currency_code NOT NULL,
  reference_external_transaction_id identity_text,
  reference_transaction_id identity_text REFERENCES wager_transaction,
  status text NOT NULL CHECK (status IN ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
  failure_code text,
  result_balance financial_amount,
  result_currency currency_code,
  created_at timestamptz NOT NULL,
  processed_at timestamptz,
  UNIQUE (provider_id, external_transaction_id),
  CHECK ((result_balance IS NULL) = (result_currency IS NULL)),
  CHECK ((status IN ('PROCESSED','REJECTED')) = (result_balance IS NOT NULL)),
  CHECK ((status IN ('PROCESSED','REJECTED','FAILED')) = (processed_at IS NOT NULL)),
  CHECK ((status IN ('REJECTED','FAILED')) = (failure_code IS NOT NULL)),
  CHECK (kind = 'LOSS' OR amount > 0),
  CHECK ((kind = 'OPENING') = (provider_id = '@opening')),
  CHECK ((kind = 'OPENING') = starts_with(idempotency_key, '@opening:')),
  CHECK (kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
  CHECK (kind NOT IN ('OPENING','BET') OR reference_external_transaction_id IS NULL),
  CHECK (reference_external_transaction_id IS DISTINCT FROM external_transaction_id),
  CHECK (status <> 'PENDING_REFERENCE' OR reference_external_transaction_id IS NOT NULL),
  CHECK ((reference_transaction_id IS NOT NULL) =
    (status = 'PROCESSED' AND reference_external_transaction_id IS NOT NULL))
);
CREATE UNIQUE INDEX reversal_once_per_kind ON wager_transaction (reference_transaction_id, kind)
  WHERE status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK');
CREATE INDEX wager_wallet ON wager_transaction (wallet_id);
CREATE INDEX wager_reference ON wager_transaction (reference_transaction_id) WHERE reference_transaction_id IS NOT NULL;
CREATE INDEX pending_reference ON wager_transaction (created_at, id) WHERE status = 'PENDING_REFERENCE';

CREATE TABLE wallet_ledger_entry (
  id identity_text PRIMARY KEY,
  wallet_id identity_text NOT NULL REFERENCES wallet,
  transaction_id identity_text NOT NULL REFERENCES wager_transaction,
  wallet_version bigint NOT NULL CHECK (wallet_version >= 1),
  direction text NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  amount financial_amount NOT NULL CHECK (amount > 0),
  currency currency_code NOT NULL,
  balance_before financial_amount NOT NULL,
  balance_after financial_amount NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (transaction_id, wallet_id), UNIQUE (wallet_id, wallet_version),
  CHECK (balance_after = balance_before + CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)
);

CREATE TABLE inbox_message (
  consumer_name identity_text NOT NULL,
  message_id identity_text NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL,
  processed_at timestamptz,
  PRIMARY KEY (consumer_name, message_id)
);
CREATE TABLE outbox_message (
  id identity_text PRIMARY KEY,
  aggregate_id identity_text NOT NULL,
  event_type identity_text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  published_at timestamptz,
  CHECK (published_at IS NULL OR next_attempt_at IS NULL),
  CHECK (jsonb_typeof(payload) = 'object' AND jsonb_exists_all(payload, ARRAY['eventId','aggregateId','eventType','version','occurredAt','data'])
    AND payload->>'eventId' = id AND payload->>'aggregateId' = aggregate_id AND payload->>'eventType' = event_type)
);
CREATE INDEX outbox_due ON outbox_message (coalesce(next_attempt_at, occurred_at), id) WHERE published_at IS NULL;

CREATE FUNCTION deny_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER immutable_ledger BEFORE UPDATE OR DELETE OR TRUNCATE ON wallet_ledger_entry
  FOR EACH STATEMENT EXECUTE FUNCTION deny_ledger_mutation();

CREATE FUNCTION validate_wager() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target wager_transaction%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('PROCESSED','REJECTED','FAILED') OR
       (to_jsonb(NEW) - ARRAY['status','failure_code','result_balance','result_currency','processed_at','reference_transaction_id'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status','failure_code','result_balance','result_currency','processed_at','reference_transaction_id'])
       OR (OLD.status = 'PENDING_REFERENCE' AND NEW.status = 'PENDING') THEN
      RAISE EXCEPTION 'invalid wager transition' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.status = 'PROCESSED' THEN
    IF NEW.result_currency <> NEW.currency OR NOT EXISTS (
      SELECT 1 FROM wallet WHERE id = NEW.wallet_id AND player_id = NEW.player_id AND currency = NEW.currency
    ) THEN RAISE EXCEPTION 'wallet identity mismatch' USING ERRCODE = '23514'; END IF;
  END IF;
  IF NEW.reference_transaction_id IS NOT NULL THEN
    SELECT * INTO target FROM wager_transaction WHERE id = NEW.reference_transaction_id;
    IF NOT FOUND OR target.status <> 'PROCESSED' OR
      (target.provider_id, target.external_transaction_id, target.player_id, target.wallet_id, target.currency, target.round_id)
      IS DISTINCT FROM
      (NEW.provider_id, NEW.reference_external_transaction_id, NEW.player_id, NEW.wallet_id, NEW.currency, NEW.round_id)
      OR NOT (target.kind = 'BET' OR (NEW.kind = 'ROLLBACK' AND target.kind IN ('WIN','REFUND')))
      OR (NEW.kind IN ('REFUND','ROLLBACK') AND NEW.amount <> target.amount) THEN
      RAISE EXCEPTION 'invalid wager reference' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_wager BEFORE INSERT OR UPDATE ON wager_transaction FOR EACH ROW EXECUTE FUNCTION validate_wager();

CREATE FUNCTION check_wallet_movement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous_balance numeric := 0;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 THEN RAISE EXCEPTION 'invalid initial version' USING ERRCODE = '23514'; END IF;
    IF NEW.balance = 0 THEN RETURN NULL; END IF;
  ELSE
    IF (NEW.id, NEW.player_id, NEW.currency, NEW.created_at) IS DISTINCT FROM
       (OLD.id, OLD.player_id, OLD.currency, OLD.created_at) OR
       NEW.version <> OLD.version + (CASE WHEN NEW.balance <> OLD.balance THEN 1 ELSE 0 END) THEN
      RAISE EXCEPTION 'invalid wallet transition' USING ERRCODE = '23514';
    END IF;
    IF OLD.balance = NEW.balance THEN RETURN NULL; END IF;
    previous_balance := OLD.balance;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM wallet_ledger_entry WHERE wallet_id = NEW.id AND wallet_version = NEW.version
      AND balance_before = previous_balance AND balance_after = NEW.balance) THEN
    RAISE EXCEPTION 'wallet movement lacks ledger entry' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER wallet_movement AFTER INSERT OR UPDATE ON wallet DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_wallet_movement();

CREATE FUNCTION check_ledger_origin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tx wager_transaction%ROWTYPE;
DECLARE expected_direction text;
BEGIN
  SELECT * INTO STRICT tx FROM wager_transaction WHERE id = NEW.transaction_id;
  expected_direction := CASE
    WHEN tx.kind = 'BET' THEN 'DEBIT'
    WHEN tx.kind = 'ROLLBACK' AND EXISTS
      (SELECT 1 FROM wager_transaction WHERE id = tx.reference_transaction_id AND kind <> 'BET') THEN 'DEBIT'
    ELSE 'CREDIT' END;
  IF tx.status <> 'PROCESSED' OR tx.kind = 'LOSS' OR tx.wallet_id <> NEW.wallet_id OR tx.currency <> NEW.currency
    OR tx.amount <> NEW.amount OR tx.result_balance <> NEW.balance_after OR NEW.direction <> expected_direction
    OR (tx.kind = 'OPENING') <> (NEW.wallet_version = 1)
    OR NOT EXISTS (SELECT 1 FROM wallet WHERE id = NEW.wallet_id AND version >= NEW.wallet_version)
    OR (NEW.wallet_version = 1 AND NEW.balance_before <> 0)
    OR EXISTS (SELECT 1 FROM wallet WHERE id = NEW.wallet_id AND version = NEW.wallet_version AND balance <> NEW.balance_after)
    OR EXISTS (SELECT 1 FROM wallet_ledger_entry WHERE wallet_id = NEW.wallet_id AND wallet_version = NEW.wallet_version + 1
      AND balance_before <> NEW.balance_after) THEN
    RAISE EXCEPTION 'ledger origin mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_origin AFTER INSERT ON wallet_ledger_entry DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_ledger_origin();

CREATE FUNCTION check_processed_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'PROCESSED' AND NEW.kind <> 'LOSS' AND NOT EXISTS (
    SELECT 1 FROM wallet_ledger_entry WHERE transaction_id = NEW.id AND wallet_id = NEW.wallet_id
  ) THEN RAISE EXCEPTION 'processed movement lacks ledger entry' USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER processed_entry AFTER INSERT OR UPDATE ON wager_transaction DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_processed_entry();
