# Architecture & Engineering Decisions — Distributed Wagering Processor

Este documento detalha a arquitetura, os *Architecture Decision Records* (ADRs), o desenho de *schema* e *triggers* no PostgreSQL, a taxonomia de falhas, a matriz de recuperação de desastres, as camadas de segurança e as limitações conhecidas da solução.

---

## 1. Visão Arquitetural e Fronteiras (DDD + Hexagonal)

```mermaid
flowchart TB
    subgraph Edge["Borda e Transporte"]
        NG["Nginx (:8080) — Rate Limit, Payload 32k, JSON 429/503"]
        HTTP["Controllers HTTP (Wallets, Wagering, Ops, Health)"]
        SQSC["WagerSqsConsumerWorker (wager-transactions.fifo)"]
    end

    subgraph App["Camada de Aplicação Pura (src/application)"]
        UC1["OpenWalletUseCase"]
        UC2["ProcessWagerTransactionUseCase (Único para HTTP e SQS)"]
        UC3["ResolvePendingReferencesUseCase"]
        UC4["ReconcileWalletUseCase"]
        PORTS["Portas Hexagonais (UnitOfWork, Repositories, Identity, Observability)"]
    end

    subgraph Dom["Núcleo de Domínio Puro (src/domain)"]
        M["Money (Decimal exato, escala 2, imutável)"]
        W["Wallet (Aggregate Root)"]
        L["WalletLedgerEntry (Append-only imutável)"]
        T["WagerTransaction (Máquina de estados estrita)"]
        IO["InboxMessage & OutboxMessage + IntegrationEvent<T>"]
    end

    subgraph Infra["Adaptadores de Infraestrutura (src/infrastructure)"]
        UOW["MikroOrmUnitOfWork (PostgreSQL 17, READ COMMITTED)"]
        OUT["OutboxPublisherWorker (Lane-aware SKIP LOCKED)"]
        PREF["PendingReferenceWorker (Exponential Backoff + Jitter)"]
        CHK["SystemCheckupService (Auditoria global de invariantes)"]
        AUTH["ProviderIdentityAdapter (OIDC JWKS RS256 / noop)"]
    end

    NG --> HTTP
    HTTP --> UC1 & UC2 & UC4
    SQSC --> UC2
    PREF --> UC3
    UC1 & UC2 & UC3 & UC4 --> Dom
    UC1 & UC2 & UC3 & UC4 --> PORTS
    PORTS -.->|"Implementado por"| UOW & AUTH
    OUT --> UOW
```

### Guardrails Automatizados de Fronteira
- **`tests/architecture/domain-purity.spec.ts`:** Falha o build caso qualquer arquivo em `src/domain` ou `src/application` importe `@nestjs/*`, `@mikro-orm/*`, `@aws-sdk/*` ou `express`, ou caso qualquer rota de negócio receba acidentalmente `@Public()`.
- **`scripts/check-money.ts` (`bun run check:money`):** Varre `src/` bloqueando `parseFloat`, `Number.parseFloat` ou campos monetários tipados como `number`.

---

## 2. Architecture Decision Records (ADRs)

### ADR-01 — Precisão Monetária (`Money` com `decimal.js` + `NUMERIC(20,2)`)
- **Contexto:** Ponto flutuante binário IEEE-754 (`number`) introduz erros de representação (`0.1 + 0.2 !== 0.3`), configurando falha eliminatória em processamento financeiro.
- **Decisão:** `Money` encapsula `decimal.js` configurado com `ROUND_HALF_EVEN` e validação estrita por expressão regular (`^(?:0|[1-9]\d*)\.\d{2}$` nos contratos de entrada). No PostgreSQL utilizamos `NUMERIC(20,2)` trafegando sempre como `string` no driver `pg` e nos `EntitySchema` do MikroORM.
- **Trade-off:** Pequeno custo adicional de alocação frente a `bigint` puro em centavos, compensado pela aderência literal ao modelo de referência (§6.1) e legibilidade direta em auditorias SQL (`1000.00` em vez de `100000`).

### ADR-02 — MikroORM 6 com `EntitySchema` Externo e `UnitOfWork` Explícito
- **Decisão:** Adotamos `@mikro-orm/postgresql` mantendo os schemas relacionais (`src/infrastructure/persistence/schemas/persistence.schemas.ts`) fora de `src/domain`, com reidratação explícita via `Entity.rehydrate(...)` (que reconstrói estado persistido sem reexecutar regras de transição, conforme §6.0).
- **Estratégia Transacional:** `MikroOrmUnitOfWork` abre uma transação explícita (`fork.transactional`) aplicando `SET LOCAL lock_timeout = '2000ms'` e `SET LOCAL statement_timeout = '5000ms'` por transação para proteger o pool de conexões em cenários de contenção severa.

### ADR-03 — Controle de Concorrência: Lock Pessimista por Carteira (`SELECT ... FOR UPDATE`)
- **Opções consideradas:**
  1. *Optimistic Locking* puro (`UPDATE wallets ... WHERE id = ? AND version = ?`);
  2. *Pessimistic Row-Level Locking* (`SELECT ... FOR UPDATE` na linha da `wallet`) + `version` monotônica como defesa em profundidade.
- **Decisão:** **Lock pessimista por `walletId`** (`LockMode.PESSIMISTIC_WRITE`) em `READ COMMITTED`.
- **Justificativa:** Em *hot wallets* (dezenas de operações concorrentes na mesma carteira ou *burst* de provedores), *optimistic locking* causa tempestade de abortos e *retries* disputando conexões. Com `SELECT ... FOR UPDATE` na `walletId`:
  - Operações de **carteiras diferentes** rodam 100% em paralelo (zero lock global);
  - Operações da **mesma carteira** enfileiram ordenadamente no lock manager do PostgreSQL (~3–10 ms por transação);
  - Há uma **única ordem de aquisição de lock** (`wallet -> wager_transaction`), eliminando estruturalmente *deadlocks* entre transações de aposta.

### ADR-04 — Idempotência Persistente, `observed_balance` e Corrida Cross-Wallet (`23505`)
- **Decisão:**
  - Chave primária lógica `(provider_id, idempotency_key)` avaliada **após** adquirir o lock da carteira, com `payload_hash = "sha256:" + sha256(canonicalJson(businessFields))` (chaves ordenadas recursivamente, excluindo headers/transporte).
  - Persistimos `observed_balance` e `observed_currency` na linha de `wager_transactions` no instante da execução para cumprir rigorosamente a §7.7 (*replay* devolve o saldo observado na época, mesmo que apostas posteriores já tenham alterado o saldo vivo da carteira).
  - **Edge case blindado (Auditoria Adversarial):** Se duas requisições concorrentes reutilizarem a **mesma** `Idempotency-Key` apontando para **duas carteiras distintas** (`wallet-A` e `wallet-B`), os locks de linha são independentes e o perdedor atinge `SQLSTATE 23505` no índice único `wager_tx_provider_idempotency_uq`. O `ProcessWagerTransactionUseCase` captura `23505`, consulta a transação vencedora e responde deterministicamente `409 IDEMPOTENCY_CONFLICT` (ou *replay* caso o hash seja idêntico), nunca vazando `500`.

### ADR-05 — Política Estrita de Reversão Única (`REFUND` vs `ROLLBACK`)
- **Contexto:** A regra §7.4 proíbe reverter uma referência duas vezes pelo mesmo tipo, e o invariante global (§3) proíbe **duplicar créditos**. Se uma `BET` recebesse um `REFUND` (+crédito) e depois um `ROLLBACK` referenciando a mesma `BET` (+crédito), haveria crédito duplo.
- **Decisão:** O índice único parcial `wager_tx_single_reversal_uq` (`ON wager_transactions (reference_transaction_id) WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK')`) garante no banco que cada transação seja revertida com sucesso **no máximo uma única vez**. Caso seja necessário estornar um `REFUND`, envia-se um `ROLLBACK` referenciando o `externalTransactionId` do próprio `REFUND` (permitido pela §7.3, gerando um `DEBIT`).

### ADR-06 — Transactional Outbox *Lane-Aware* e Worker de `PENDING_REFERENCE`
- **Outbox:** Eventos de integração (`WagerTransactionProcessed`, `WagerTransactionRejected`, `WalletBalanceChanged`, `WagerTransactionPendingReference`) são gravados na mesma transação SQL da mudança financeira. O `OutboxPublisherWorker` faz *claim* ordenado por `seq` (`FOR UPDATE SKIP LOCKED` + `lease_until`), pulando carteiras já arrendadas por outra réplica ou em *backoff*, publica carteiras distintas em paralelo (mantendo sequência estrita dentro da mesma carteira com `MessageGroupId = walletId` e `MessageDeduplicationId = eventId`) e confirma o lote num único `UPDATE ... WHERE id IN (...)`.
- **Referências Fora de Ordem (`PENDING_REFERENCE`):** Quando um `REFUND`/`ROLLBACK` chega antes da transação referenciada, persiste como `PENDING_REFERENCE` (`202 Accepted` no HTTP / `ack` no SQS). Quando a transação pai commita, ela adianta `next_attempt_at = NOW()` das dependentes (*nudge*), e o `PendingReferenceWorker` reprocessa com *backoff* exponencial + *jitter* até o limite `PENDING_REF_MAX_ATTEMPTS` / `PENDING_REF_TTL_SECONDS` (expirando como `REJECTED(REFERENCE_NOT_FOUND)` + evento na Outbox).

### ADR-07 — Autenticação OIDC/JWKS (`ProviderIdentityPort`) e Isolamento Multi-Provedor
- **Decisão:** Conforme dimensionado na seção 2, não implementamos tabela própria de usuários/senhas. Definimos a porta `ProviderIdentityPort` acionada por um `AuthGuard` global *deny-by-default*:
  - **`AUTH_MODE=jwks`:** Valida criptograficamente JWTs `RS256` emitidos por IdP externo (Keycloak/Zitadel via `client_credentials`) contra o endpoint JWKS (`jose`), extraindo `provider_id` e escopos. Testado ponta a ponta em `tests/integration/http-api-and-security.spec.ts`.
  - **`AUTH_MODE=noop`:** Modo explícito de avaliação rápida para desenvolvimento/docker local (suportando `Authorization: Bearer provider:<providerId>` para testar isolamento ou `backoffice` por padrão).
  - **Anti-IDOR & RBAC:** Provedores autenticados ficam restritos ao próprio `providerId` (`403` ao tentar submeter por outro provedor, `404` ao tentar inspecionar transação alheia) e não podem criar carteiras nem rodar reconciliação/`checkup` (exclusivos de `backoffice`).

---

## 3. Garantias no Schema PostgreSQL (§5.9)

| Garantia | Mecanismo no PostgreSQL (`Migration20261201120000`) |
| :--- | :--- |
| **Uma wallet por jogador + moeda** | `CONSTRAINT wallets_player_currency_uq UNIQUE (player_id, currency)` |
| **Saldo nunca negativo** | `CONSTRAINT wallets_balance_non_negative_ck CHECK (balance >= 0)` |
| **Idempotência por provedor** | `UNIQUE (provider_id, idempotency_key)` e `UNIQUE (provider_id, external_transaction_id)` |
| **Reversão única por referência** | Índice parcial `wager_tx_single_reversal_uq` em `(reference_transaction_id)` |
| **Status terminais imutáveis** | Trigger `wager_tx_lifecycle_row_trg` bloqueia `DELETE`, `TRUNCATE` e `UPDATE` após `PROCESSED`/`REJECTED`/`FAILED` |
| **Ledger estritamente append-only** | Triggers `ledger_append_only_row_trg` e `ledger_append_only_truncate_trg` bloqueiam `UPDATE`/`DELETE`/`TRUNCATE` |
| **Aritmética e encadeamento do ledger** | `CHECK` aritmético na linha + trigger `ledger_chain_continuity_trg` exigindo `NEW.balance_before == prev.balance_after` e bloqueando lançamentos para `LOSS`/`REJECTED` |
| **Paridade `wallet == ledger` no Commit** | Constraint trigger **`DEFERRABLE INITIALLY DEFERRED`** (`wallets_ledger_parity_deferred_trg`) valida no `COMMIT` que `(wallets.balance, wallets.version)` coincide exatamente com o último lançamento do ledger |

---

## 4. Máquina de Estados, `FailureCode` e Mapeamento HTTP

```mermaid
stateDiagram-v2
    [*] --> PENDING: WagerTransaction.create()
    PENDING --> PROCESSED: Saldo/regras OK (Terminal)
    PENDING --> REJECTED: Violação de regra de negócio (Terminal)
    PENDING --> PENDING_REFERENCE: Referência ausente
    PENDING --> FAILED: Defeito permanente auditável (Terminal)
    PENDING_REFERENCE --> PROCESSED: Worker resolve após chegada da referência (Terminal)
    PENDING_REFERENCE --> REJECTED: Violação ou TTL/MaxAttempts esgotado (Terminal)
```

> **Papel do estado `FAILED` (§6.3):** O estado terminal `FAILED` integra o modelo de domínio exigido pelo §6.3 para registrar defeitos permanentes auditáveis pós-registro (via `WagerTransaction.fail(...)`). Já falhas transitórias ou de infraestrutura ocorridas **antes do `COMMIT`** (queda de banco, pool esgotado, `lock_timeout` ou `statement_timeout`) disparam *rollback* atômico completo no PostgreSQL e respondem `503 Service Unavailable` no HTTP (com `Retry-After: 1`) ou *retry* com *backoff* na fila SQS, sem gravar linhas residuais.

### Taxonomia de `FailureCode` (§7.2)

| `FailureCode` | Quando ocorre | Ação recomendada ao provedor |
| :--- | :--- | :--- |
| `INSUFFICIENT_FUNDS` | `BET` maior que o saldo disponível da carteira | Não reenviar; informar saldo insuficiente ao jogador |
| `REVERSAL_INSUFFICIENT_FUNDS` | `ROLLBACK` de `WIN`/`REFUND` deixaria saldo negativo (§7.9) | Não reenviar; escalar para conciliação operacional |
| `CURRENCY_MISMATCH` | Moeda da operação difere da moeda da carteira | Corrigir configuração de moeda |
| `WALLET_PLAYER_MISMATCH` | `walletId` pertence a outro `playerId` | Corrigir vínculo de sessão/carteira |
| `REFERENCE_NOT_FOUND` | `PENDING_REFERENCE` esgotou tentativas/TTL sem chegada da referência | Verificar se a aposta original foi realmente gerada |
| `REFERENCE_CONTEXT_MISMATCH` | Referência pertence a outro player, wallet, moeda ou `roundId` | Corrigir payload |
| `INVALID_REFERENCE_KIND` | Ex.: `REFUND` apontando para `WIN` em vez de `BET` | Corrigir tipo de operação |
| `REFERENCE_NOT_PROCESSED` | Operação tenta reverter/premiar referência `REJECTED` | Não reenviar |
| `REFERENCE_AMOUNT_MISMATCH` | Valor do `REFUND`/`ROLLBACK` difere do valor da referência (§7.5) | Enviar valor integral exato |
| `DUPLICATE_REVERSAL` | Transação referenciada já possui reversão `PROCESSED` | Não reenviar |
| `REFERENCE_ALREADY_REVERSED` | `WIN` aponta para uma `BET` que já sofreu `REFUND`/`ROLLBACK` `PROCESSED` (rodada anulada) | Não reenviar; a aposta já foi devolvida ao jogador |

### Mapeamento Semântico de Status HTTP (§9)

| Situação | Status HTTP | Cabeçalhos / Detalhes |
| :--- | :---: | :--- |
| Transação `PROCESSED` (inédita ou replay) | **`201 Created`** | `Idempotent-Replayed: false` ou `true` |
| Transação aceita em `PENDING_REFERENCE` | **`202 Accepted`** | `Idempotent-Replayed: false` ou `true` |
| Rejeição de negócio (`REJECTED` com `failureCode`) | **`422 Unprocessable Entity`** | Persiste auditoria e retorna `failureCode` + `balance` |
| Payload inválido, `number` JSON ou sem `Idempotency-Key` | **`400 Bad Request`** | Rejeitado na borda sem ocupar chave |
| Sem token / token OIDC inválido (`AUTH_MODE=jwks`) | **`401 Unauthorized`** | Protegido pelo `AuthGuard` global |
| Escopo insuficiente ou tentativa de IDOR entre provedores | **`403 Forbidden`** | Isolamento multi-provedor |
| Carteira ou transação inexistente | **`404 Not Found`** | Normaliza UUID inválido para `404` |
| Mesma `Idempotency-Key` com payload divergente / wallet duplicada | **`409 Conflict`** | `IDEMPOTENCY_CONFLICT` / `WALLET_ALREADY_EXISTS` |
| Rate limit excedido na borda Nginx | **`429 Too Many Requests`** | JSON padronizado + `Retry-After: 1` |
| Timeout de lock (`55P03`) / indisponibilidade transitória | **`503 Service Unavailable`** | Seguro reenviar com a mesma `Idempotency-Key` (`Retry-After: 1`) |

---

## 5. Matriz de Falhas e Recuperação

| Cenário de Falha | Comportamento do Sistema | Como está provado em teste |
| :--- | :--- | :--- |
| **Processo morre antes do `COMMIT` SQL** | PostgreSQL desfaz toda a transação; HTTP falha ou SQS reentrega após `VisibilityTimeout` sem resíduo | `schema-constraints-and-uow.spec.ts` |
| **Worker SQS morre (`SIGKILL`) após `COMMIT` e antes do `ack`** | Mensagem reentregue pelo SQS bate em `inbox_messages`, não altera saldo/ledger e recebe `ack` | `multi-process-and-chaos.spec.ts` (Cenário #5) |
| **Publisher morre após `COMMIT` ou entre `SendMessage` e `markPublished`** | `lease_until` expira; outra réplica reassume e publica com o mesmo `eventId` (`MessageDeduplicationId`) | `multi-process-and-chaos.spec.ts` (Cenário #6) |
| **`ROLLBACK`/`REFUND` chega antes da `BET`** | Gravado como `PENDING_REFERENCE`; resolvido automaticamente quando a `BET` commita | `use-cases-and-checkup.spec.ts` & `multi-process-and-chaos.spec.ts` (Cenário #7) |
| **Mensagem SQS corrompida (*poison pill*)** | Encaminhada explicitamente para `wager-transactions-dlq.fifo` com `dlqReason` e removida da fila principal | `sqs-outbox-and-workers.spec.ts` |
| **Recebimento de `SIGTERM` em deploy/scale-in** | `enableShutdownHooks()` aborta *long-polling* ocioso, aguarda mensagem em voo e devolve visibilidade (`0s`) das restantes | `wager-sqs-consumer.worker.ts` |
| **PostgreSQL ou SQS indisponível** | `/health/live` permanece `200` (sem *crash-loop*); `/health/ready` vai a `503` removendo do balanceamento | `health.controller.ts` |

---

## 6. Segurança em Profundidade e `SystemCheckupService`

1. **Borda Nginx:** Limite de corpo (`32k`), ocultação de versão (`server_tokens off`), bloqueio externo de `/metrics` (`403`), *rate limiting* dedicado em reconciliação e respostas de erro da borda (`429`, `502`, `503`, `504`) padronizadas em JSON.
2. **Aplicação (RBAC + OAuth2 Scopes + Fail-Closed):** Catraca global *deny-by-default* (`APP_GUARD`), validação `zod` `.strict()`, normalização de UUIDs, headers defensivos (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`) e redação automática de tokens, cookies e valores monetários nos logs (`pino` `redact`, provado em `tests/unit/observability-redaction.spec.ts`). A autorização combina papéis (`provider`, `backoffice`) com escopos granulares OAuth2 (`wallets:write`, `wallets:read`, `wagering:write`, `wagering:read`, `ops:reconcile` e super-escopo `ops:backoffice`) de forma *fail-closed*; os endpoints `GET /wallets/:walletId` e `GET /wallets/:walletId/ledger` são restritos exclusivamente a `backoffice` com escopo `wallets:read` (evitando IDOR cross-provider).
3. **Containers:** Build multi-stage enxuto em Alpine atualizado (`bun install --frozen-lockfile --production`) rodando sob usuário não-privilegiado (`uid=1000(bun)`) com `dumb-init`, portas de infraestrutura vinculadas a `127.0.0.1` no `docker-compose.yml` e probe HTTP opcional (`WORKER_HEALTH_PORT`) para instâncias dedicadas de workers.
4. **Diagnóstico Contínuo (`SystemCheckupService` — `/ops/checkup` e `bun run checkup`):** Verifica globalmente em milissegundos (1) paridade `wallets.balance == Σ(ledger)` em todas as carteiras, (2) continuidade da cadeia de versões no ledger, (3) SLA de `PENDING_REFERENCE`, (4) *lag* da Outbox e (5) profundidade da DLQ no SQS.

---

## 7. Limitações Conhecidas e Evolução para Produção

- **Escala Decimal Fixa (`2` casas):** Atende moedas de centavos (`BRL`, `USD`, `EUR`), conforme escopo da §6.1. Para suporte global completo (ex.: `JPY` com `0` casas ou `KWD` com `3` casas), a evolução natural é parametrizar a escala pela tabela ISO-4217 e `NUMERIC(20, 4)`.
- **Limite Físico de 1 *Hot Wallet* Síncrona:** Como cada mutação serializa no lock de linha do PostgreSQL, a vazão máxima de **uma única carteira quente** via HTTP é limitada por `1 / lock_hold_time` (~100–140 TPS localmente). No canal SQS, uma evolução de alta escala é agrupar múltiplas mensagens da mesma carteira recebidas num lote em uma única transação SQL.
- **Particionamento e Retenção:** Em produção contínua (dezenas de milhões de apostas/mês), `wallet_ledger_entries` e `wager_transactions` devem usar particionamento declarativo mensal no PostgreSQL, e `outbox_messages` / `inbox_messages` já processadas devem ter *job* de expurgo/arquivamento após a janela de retenção.
- **Janela de `VisibilityTimeout` em lotes SQS:** Lotes de até 10 mensagens são processados sequencialmente sob `VisibilityTimeout = 30s` (com `statement_timeout = 5s` e `lock_timeout = 2s`); caso um lote extremo exceda 30s e haja reentrega, `inbox_messages` + lock pessimista por carteira impedem qualquer duplicidade financeira, sendo a evolução natural um *heartbeat* (`ChangeMessageVisibility`) por mensagem.
- **`WIN` sem transação referenciada e Reversão Única:** `WIN` sem referência é suportado intencionalmente para prêmios promocionais/jackpots (§7.3), e a reversão única por transação (`wager_tx_single_reversal_uq`) protege contra dupla devolução (`REFUND` + `ROLLBACK` sobre a mesma `BET`).
- **UUIDv7 em Escala Bilionária:** Migrar PKs UUIDv4 para `Bun.randomUUIDv7()` ordenado no tempo junto ao particionamento mensal para reduzir *page splits* em B-Tree.
