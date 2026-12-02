import { Migration } from "@mikro-orm/migrations";

/**
 * Schema relacional blindado com garantias aplicadas diretamente no PostgreSQL (§5.9):
 * - Precisão monetária exata com `NUMERIC(20,2)` e `CHECK (balance >= 0)`
 * - Unicidade de carteira `(player_id, currency)` e idempotência `(provider_id, idempotency_key)`
 * - Reversão única via índice único parcial em `reference_transaction_id`
 * - Imutabilidade estrutural de estados terminais em `wager_transactions`
 * - Ledger estritamente append-only (`BEFORE UPDATE OR DELETE OR TRUNCATE`) + continuidade encadeada
 * - Paridade `wallets.(balance, version) == latest_ledger_entry` verificada no COMMIT via
 *   `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED`
 */
export class Migration20261201120000_InitialWageringSchema extends Migration {
  public override async up(): Promise<void> {
    this.addSql(`
      CREATE TABLE wallets (
        id UUID PRIMARY KEY,
        player_id VARCHAR(128) NOT NULL,
        currency CHAR(3) NOT NULL,
        balance NUMERIC(20, 2) NOT NULL,
        version INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT wallets_player_currency_uq UNIQUE (player_id, currency),
        CONSTRAINT wallets_id_currency_uq UNIQUE (id, currency),
        CONSTRAINT wallets_currency_iso_ck CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT wallets_balance_non_negative_ck CHECK (balance >= 0),
        CONSTRAINT wallets_version_positive_ck CHECK (version >= 1)
      );
    `);

    this.addSql(`
      CREATE TABLE wager_transactions (
        id UUID PRIMARY KEY,
        provider_id VARCHAR(128) NOT NULL,
        external_transaction_id VARCHAR(255) NOT NULL,
        idempotency_key VARCHAR(255) NOT NULL,
        payload_hash VARCHAR(128) NOT NULL,
        wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
        player_id VARCHAR(128) NOT NULL,
        round_id VARCHAR(255) NOT NULL,
        game_id VARCHAR(255) NOT NULL,
        kind VARCHAR(32) NOT NULL,
        status VARCHAR(32) NOT NULL,
        amount NUMERIC(20, 2) NOT NULL,
        currency CHAR(3) NOT NULL,
        reference_external_transaction_id VARCHAR(255) NULL,
        reference_transaction_id UUID NULL REFERENCES wager_transactions(id) ON DELETE RESTRICT,
        failure_code VARCHAR(64) NULL,
        observed_balance NUMERIC(20, 2) NULL,
        observed_currency CHAR(3) NULL,
        retry_attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ NULL,
        lease_until TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ NULL,
        CONSTRAINT wager_tx_provider_idempotency_uq UNIQUE (provider_id, idempotency_key),
        CONSTRAINT wager_tx_provider_external_id_uq UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT wager_tx_kind_ck CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        CONSTRAINT wager_tx_status_ck CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        CONSTRAINT wager_tx_currency_iso_ck CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT wager_tx_amount_ck CHECK ((kind = 'LOSS' AND amount >= 0) OR (kind <> 'LOSS' AND amount > 0)),
        CONSTRAINT wager_tx_retry_non_negative_ck CHECK (retry_attempts >= 0),
        CONSTRAINT wager_tx_ref_required_ck CHECK (
          (kind IN ('REFUND', 'ROLLBACK') AND reference_external_transaction_id IS NOT NULL)
          OR kind NOT IN ('REFUND', 'ROLLBACK')
        ),
        CONSTRAINT wager_tx_failure_code_ck CHECK (
          (status IN ('REJECTED', 'FAILED') AND failure_code IS NOT NULL)
          OR (status NOT IN ('REJECTED', 'FAILED') AND failure_code IS NULL)
        )
      );
    `);

    this.addSql(`
      CREATE UNIQUE INDEX wager_tx_single_reversal_uq
        ON wager_transactions (reference_transaction_id)
        WHERE status = 'PROCESSED'
          AND kind IN ('REFUND', 'ROLLBACK')
          AND reference_transaction_id IS NOT NULL;

      CREATE INDEX wager_tx_pending_ref_due_idx
        ON wager_transactions (next_attempt_at)
        WHERE status = 'PENDING_REFERENCE';

      CREATE INDEX wager_tx_wallet_created_idx
        ON wager_transactions (wallet_id, created_at DESC);
    `);

    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        seq BIGSERIAL UNIQUE NOT NULL,
        id UUID PRIMARY KEY,
        wallet_id UUID NOT NULL,
        wallet_version INTEGER NOT NULL,
        transaction_id UUID NOT NULL REFERENCES wager_transactions(id) ON DELETE RESTRICT,
        direction VARCHAR(16) NOT NULL,
        currency CHAR(3) NOT NULL,
        amount NUMERIC(20, 2) NOT NULL,
        balance_before NUMERIC(20, 2) NOT NULL,
        balance_after NUMERIC(20, 2) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT ledger_wallet_currency_fk FOREIGN KEY (wallet_id, currency)
          REFERENCES wallets(id, currency) ON DELETE RESTRICT,
        CONSTRAINT ledger_wallet_tx_uq UNIQUE (wallet_id, transaction_id),
        CONSTRAINT ledger_wallet_version_uq UNIQUE (wallet_id, wallet_version),
        CONSTRAINT ledger_direction_ck CHECK (direction IN ('DEBIT', 'CREDIT')),
        CONSTRAINT ledger_positive_amount_ck CHECK (amount > 0),
        CONSTRAINT ledger_non_negative_balances_ck CHECK (balance_before >= 0 AND balance_after >= 0),
        CONSTRAINT ledger_arithmetic_ck CHECK (
          (direction = 'CREDIT' AND balance_after = balance_before + amount)
          OR (direction = 'DEBIT' AND balance_after = balance_before - amount)
        )
      );

      CREATE INDEX ledger_wallet_cursor_idx
        ON wallet_ledger_entries (wallet_id, seq DESC);
    `);

    this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name VARCHAR(128) NOT NULL,
        message_id VARCHAR(255) NOT NULL,
        payload_hash VARCHAR(128) NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ NULL,
        PRIMARY KEY (consumer_name, message_id)
      );

      CREATE TABLE outbox_messages (
        seq BIGSERIAL UNIQUE NOT NULL,
        id UUID PRIMARY KEY,
        aggregate_id UUID NOT NULL,
        event_type VARCHAR(128) NOT NULL,
        payload JSONB NOT NULL,
        occurred_at TIMESTAMPTZ NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ NULL,
        lease_until TIMESTAMPTZ NULL,
        published_at TIMESTAMPTZ NULL,
        CONSTRAINT outbox_attempts_non_negative_ck CHECK (attempts >= 0)
      );

      CREATE INDEX outbox_messages_pending_idx
        ON outbox_messages (next_attempt_at, seq)
        WHERE published_at IS NULL;

      CREATE INDEX outbox_messages_aggregate_seq_idx
        ON outbox_messages (aggregate_id, seq)
        WHERE published_at IS NULL;
    `);

    // 1. Protege status terminal e atributos imutáveis em wager_transactions
    this.addSql(`
      CREATE OR REPLACE FUNCTION fn_guard_wager_transaction_lifecycle()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $$
      BEGIN
        IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
          RAISE EXCEPTION 'wager_transactions records are auditable and cannot be deleted'
            USING ERRCODE = '23514';
        END IF;

        IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
          RAISE EXCEPTION 'Cannot transition wager_transaction % out of terminal status %', OLD.id, OLD.status
            USING ERRCODE = '23514';
        END IF;

        IF NEW.id <> OLD.id
          OR NEW.provider_id <> OLD.provider_id
          OR NEW.external_transaction_id <> OLD.external_transaction_id
          OR NEW.idempotency_key <> OLD.idempotency_key
          OR NEW.payload_hash <> OLD.payload_hash
          OR NEW.wallet_id <> OLD.wallet_id
          OR NEW.player_id <> OLD.player_id
          OR NEW.round_id <> OLD.round_id
          OR NEW.game_id <> OLD.game_id
          OR NEW.kind <> OLD.kind
          OR NEW.amount <> OLD.amount
          OR NEW.currency <> OLD.currency
          OR NEW.reference_external_transaction_id IS DISTINCT FROM OLD.reference_external_transaction_id
        THEN
          RAISE EXCEPTION 'Immutable business fields of wager_transaction % cannot be modified', OLD.id
            USING ERRCODE = '23514';
        END IF;

        RETURN NEW;
      END;
      $$;

      CREATE TRIGGER wager_tx_lifecycle_row_trg
        BEFORE UPDATE OR DELETE ON wager_transactions
        FOR EACH ROW
        EXECUTE FUNCTION fn_guard_wager_transaction_lifecycle();

      CREATE TRIGGER wager_tx_forbid_truncate_trg
        BEFORE TRUNCATE ON wager_transactions
        FOR EACH STATEMENT
        EXECUTE FUNCTION fn_guard_wager_transaction_lifecycle();
    `);

    // 2. Proteção append-only em wallet_ledger_entries
    this.addSql(`
      CREATE OR REPLACE FUNCTION fn_forbid_ledger_mutation()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $$
      BEGIN
        RAISE EXCEPTION 'wallet_ledger_entries is strictly append-only; % is forbidden', TG_OP
          USING ERRCODE = '23514';
      END;
      $$;

      CREATE TRIGGER ledger_append_only_row_trg
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW
        EXECUTE FUNCTION fn_forbid_ledger_mutation();

      CREATE TRIGGER ledger_append_only_truncate_trg
        BEFORE TRUNCATE ON wallet_ledger_entries
        FOR EACH STATEMENT
        EXECUTE FUNCTION fn_forbid_ledger_mutation();
    `);

    // 3. Continuidade da cadeia e bloqueio de lançamentos sem efeito no saldo antes do insert
    this.addSql(`
      CREATE OR REPLACE FUNCTION fn_verify_ledger_chain_before_insert()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $$
      DECLARE
        v_prev_after NUMERIC(20, 2);
        v_prev_version INTEGER;
        v_tx_kind VARCHAR(32);
        v_tx_status VARCHAR(32);
      BEGIN
        SELECT kind, status
          INTO v_tx_kind, v_tx_status
          FROM wager_transactions
          WHERE id = NEW.transaction_id;

        -- Só transação PROCESSED (e nunca LOSS) movimenta saldo. A lista é positiva para que
        -- um estado novo ou intermediário (PENDING, PENDING_REFERENCE) não escape da regra.
        IF v_tx_kind = 'LOSS' OR v_tx_status IS DISTINCT FROM 'PROCESSED' THEN
          RAISE EXCEPTION 'Transaction % (kind=%, status=%) cannot produce a ledger entry',
            NEW.transaction_id, v_tx_kind, v_tx_status
            USING ERRCODE = '23514';
        END IF;

        SELECT balance_after, wallet_version
          INTO v_prev_after, v_prev_version
          FROM wallet_ledger_entries
          WHERE wallet_id = NEW.wallet_id
          ORDER BY wallet_version DESC
          LIMIT 1;

        IF NOT FOUND THEN
          IF NEW.balance_before <> 0 THEN
            RAISE EXCEPTION 'First ledger entry for wallet % must start at balance_before = 0.00 (got %)',
              NEW.wallet_id, NEW.balance_before
              USING ERRCODE = '23514';
          END IF;
          IF NEW.wallet_version NOT IN (1, 2) THEN
            RAISE EXCEPTION 'First ledger entry for wallet % must have wallet_version 1 (OPENING) or 2 (got %)',
              NEW.wallet_id, NEW.wallet_version
              USING ERRCODE = '23514';
          END IF;
        ELSE
          IF NEW.balance_before <> v_prev_after THEN
            RAISE EXCEPTION 'Ledger chain broken for wallet %: expected balance_before = %, got %',
              NEW.wallet_id, v_prev_after, NEW.balance_before
              USING ERRCODE = '23514';
          END IF;
          IF NEW.wallet_version <> v_prev_version + 1 THEN
            RAISE EXCEPTION 'Ledger version sequence broken for wallet %: expected %, got %',
              NEW.wallet_id, v_prev_version + 1, NEW.wallet_version
              USING ERRCODE = '23514';
          END IF;
        END IF;

        RETURN NEW;
      END;
      $$;

      CREATE TRIGGER ledger_chain_continuity_trg
        BEFORE INSERT ON wallet_ledger_entries
        FOR EACH ROW
        EXECUTE FUNCTION fn_verify_ledger_chain_before_insert();
    `);

    // 4. Checagem de paridade adiada para o COMMIT: wallets.(balance, version) == última entrada do ledger
    this.addSql(`
      CREATE OR REPLACE FUNCTION fn_assert_wallet_ledger_parity_at_commit()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $$
      DECLARE
        v_wallet_id UUID;
        v_wallet_balance NUMERIC(20, 2);
        v_wallet_version INTEGER;
        v_latest_after NUMERIC(20, 2);
        v_latest_version INTEGER;
      BEGIN
        IF TG_TABLE_NAME = 'wallets' THEN
          v_wallet_id := NEW.id;
        ELSE
          v_wallet_id := NEW.wallet_id;
        END IF;

        SELECT balance, version
          INTO v_wallet_balance, v_wallet_version
          FROM wallets
          WHERE id = v_wallet_id;

        IF NOT FOUND THEN
          RETURN NULL;
        END IF;

        SELECT balance_after, wallet_version
          INTO v_latest_after, v_latest_version
          FROM wallet_ledger_entries
          WHERE wallet_id = v_wallet_id
          ORDER BY wallet_version DESC
          LIMIT 1;

        IF NOT FOUND THEN
          IF v_wallet_balance <> 0 OR v_wallet_version <> 1 THEN
            RAISE EXCEPTION 'Wallet % has balance=% version=% without any corresponding ledger entry',
              v_wallet_id, v_wallet_balance, v_wallet_version
              USING ERRCODE = '23514';
          END IF;
        ELSE
          IF v_wallet_balance <> v_latest_after OR v_wallet_version <> v_latest_version THEN
            RAISE EXCEPTION 'Wallet % parity mismatch at commit: wallet(balance=%, version=%) != ledger(balance_after=%, wallet_version=%)',
              v_wallet_id, v_wallet_balance, v_wallet_version, v_latest_after, v_latest_version
              USING ERRCODE = '23514';
          END IF;
        END IF;

        RETURN NULL;
      END;
      $$;

      CREATE CONSTRAINT TRIGGER wallets_ledger_parity_deferred_trg
        AFTER INSERT OR UPDATE ON wallets
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW
        EXECUTE FUNCTION fn_assert_wallet_ledger_parity_at_commit();

      CREATE CONSTRAINT TRIGGER ledger_wallets_parity_deferred_trg
        AFTER INSERT ON wallet_ledger_entries
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW
        EXECUTE FUNCTION fn_assert_wallet_ledger_parity_at_commit();
    `);
  }

  public override async down(): Promise<void> {
    this.addSql(`
      DROP TRIGGER IF EXISTS ledger_wallets_parity_deferred_trg ON wallet_ledger_entries;
      DROP TRIGGER IF EXISTS wallets_ledger_parity_deferred_trg ON wallets;
      DROP FUNCTION IF EXISTS fn_assert_wallet_ledger_parity_at_commit();

      DROP TRIGGER IF EXISTS ledger_chain_continuity_trg ON wallet_ledger_entries;
      DROP FUNCTION IF EXISTS fn_verify_ledger_chain_before_insert();

      DROP TRIGGER IF EXISTS ledger_append_only_truncate_trg ON wallet_ledger_entries;
      DROP TRIGGER IF EXISTS ledger_append_only_row_trg ON wallet_ledger_entries;
      DROP FUNCTION IF EXISTS fn_forbid_ledger_mutation();

      DROP TRIGGER IF EXISTS wager_tx_forbid_truncate_trg ON wager_transactions;
      DROP TRIGGER IF EXISTS wager_tx_lifecycle_row_trg ON wager_transactions;
      DROP FUNCTION IF EXISTS fn_guard_wager_transaction_lifecycle();

      DROP TABLE IF EXISTS outbox_messages;
      DROP TABLE IF EXISTS inbox_messages;
      DROP TABLE IF EXISTS wallet_ledger_entries;
      DROP TABLE IF EXISTS wager_transactions;
      DROP TABLE IF EXISTS wallets;
    `);
  }
}
