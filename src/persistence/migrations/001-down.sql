DROP TABLE outbox_message, inbox_message, wallet_ledger_entry, wager_transaction, wallet;
DROP FUNCTION check_processed_entry(), check_ledger_origin(), check_wallet_movement(), validate_wager(), deny_ledger_mutation();
DROP DOMAIN currency_code, identity_text, financial_amount;
