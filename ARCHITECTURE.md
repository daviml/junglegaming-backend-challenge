# Architecture & Engineering Decisions — Distributed Wagering Processor

Este documento detalha a arquitetura, os *Architecture Decision Records* (ADRs), o desenho de *schema* e *triggers* no PostgreSQL, a taxonomia de falhas, a matriz de recuperação de desastres, as camadas de segurança e as limitações conhecidas da solução.

---

## 1. Visão Arquitetural e Fronteiras (DDD + Hexagonal)

```mermaid
flowchart TB
    subgraph Edge["Borda e Transporte"]
        NG["Nginx (:8080) — Rate Limit, Payload 32k, JSON 413/429/503"]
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
        OUT["OutboxPublisherWorker (Lane-aware SKIP LOCKED + advisory lock por carteira)"]
        PREF["PendingReferenceWorker (Exponential Backoff + Jitter)"]
        CHK["SystemCheckupService (Auditoria global de invariantes)"]
        AUTH["ProviderIdentityAdapter (OIDC JWKS RS256/ES256 + audience / noop)"]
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
- **Decisão:** `Money` encapsula `decimal.js` configurado com `ROUND_HALF_EVEN` e validação estrita por expressão regular (`^(?:0|[1-9]\d{0,17})\.\d{2}$` nos contratos de entrada — no máximo 18 dígitos inteiros, o teto físico de `NUMERIC(20,2)`). No PostgreSQL utilizamos `NUMERIC(20,2)` trafegando sempre como `string` no driver `pg` e nos `EntitySchema` do MikroORM.
- **Trade-off:** Pequeno custo adicional de alocação frente a `bigint` puro em centavos, compensado pela aderência literal ao modelo de referência (§6.1) e legibilidade direta em auditorias SQL (`1000.00` em vez de `100000`).

### ADR-02 — MikroORM 6 com `EntitySchema` Externo e `UnitOfWork` Explícito
- **Decisão:** Adotamos `@mikro-orm/postgresql` mantendo os schemas relacionais (`src/infrastructure/persistence/schemas/persistence.schemas.ts`) fora de `src/domain`, com reidratação explícita via `Entity.rehydrate(...)` (que reconstrói estado persistido sem reexecutar regras de transição, conforme §6.0).
- **Estratégia Transacional:** `MikroOrmUnitOfWork` abre uma transação explícita (`fork.transactional`) aplicando `SET LOCAL lock_timeout = '2000ms'` e `SET LOCAL statement_timeout = '5000ms'` por transação para proteger o pool de conexões em cenários de contenção severa.
- **Como o MikroORM é usado (e onde deliberadamente não é):** O ORM fica responsável pela fronteira transacional (`transactional()`), pelo lock de linha (`LockMode.PESSIMISTIC_WRITE`) e pelo mapeamento dos `EntitySchema`. Leituras do caminho financeiro usam `refresh: true` para nunca devolver estado obsoleto do *identity map*, e as escritas críticas (lançamentos de ledger, *claim* da Outbox, `SKIP LOCKED`, *nudge* de pendências) são SQL parametrizado via `em.execute`. Com isso, cada comando que toca dinheiro é explícito e auditável no código, o domínio continua livre de decorators e não existe *flush* implícito capaz de reordenar ou omitir uma escrita financeira.
- **Por que SQL explícito nas escritas financeiras:** O *flush* do ORM decide sozinho a ordem e o momento dos `INSERT`/`UPDATE` ao fim da unidade de trabalho; num caminho em que a ordem `wallet -> ledger -> wager_transaction` sustenta os triggers de encadeamento e a paridade verificada no `COMMIT`, essa decisão precisa estar no código, não no ORM. Na prática, o MikroORM entrega três coisas: abre e fecha a transação (com os `SET LOCAL` de timeout), adquire o `FOR UPDATE` da carteira e mapeia linhas para as entidades de domínio; cada escrita que move dinheiro é um comando SQL parametrizado que se lê e se testa isoladamente.

### ADR-03 — Controle de Concorrência: Lock Pessimista por Carteira (`SELECT ... FOR UPDATE`)
- **Opções consideradas:**
  1. *Optimistic Locking* puro (`UPDATE wallets ... WHERE id = ? AND version = ?`);
  2. *Pessimistic Row-Level Locking* (`SELECT ... FOR UPDATE` na linha da `wallet`) + `version` monotônica como defesa em profundidade.
- **Decisão:** **Lock pessimista por `walletId`** (`LockMode.PESSIMISTIC_WRITE`) em `READ COMMITTED`.
- **Justificativa:** Em *hot wallets* (dezenas de operações concorrentes na mesma carteira ou *burst* de provedores), *optimistic locking* causa tempestade de abortos e *retries* disputando conexões. Com `SELECT ... FOR UPDATE` na `walletId`:
  - Operações de **carteiras diferentes** rodam 100% em paralelo (zero lock global);
  - Operações da **mesma carteira** enfileiram ordenadamente no lock manager do PostgreSQL (~3–10 ms por transação);
  - Há uma **única ordem de aquisição de lock** (`wallet -> wager_transaction`), eliminando estruturalmente *deadlocks* entre transações de aposta.
- **`version` como defesa em profundidade:** A proteção contra *lost update* não depende só da disciplina da aplicação: cada lançamento grava `wallet_version`, e a constraint `ledger_wallet_version_uq UNIQUE (wallet_id, wallet_version)` faz o próprio PostgreSQL recusar duas escritas concorrentes que partam da mesma versão da carteira, mesmo que algum caminho futuro esqueça o `FOR UPDATE`.

### ADR-04 — Idempotência Persistente, `observed_balance` e Corrida Cross-Wallet (`23505`)
- **Decisão:**
  - Chave primária lógica `(provider_id, idempotency_key)` avaliada **após** adquirir o lock da carteira, com `payload_hash = "sha256:" + sha256(canonicalJson(businessFields))` (chaves ordenadas recursivamente, excluindo headers/transporte).
  - Persistimos `observed_balance` e `observed_currency` na linha de `wager_transactions` no instante da execução para cumprir rigorosamente a §7.7 (*replay* devolve o saldo observado na época, mesmo que apostas posteriores já tenham alterado o saldo vivo da carteira).
  - **Mesma chave em carteiras distintas:** Se duas requisições concorrentes reutilizarem a **mesma** `Idempotency-Key` apontando para **duas carteiras distintas** (`wallet-A` e `wallet-B`), os locks de linha são independentes e o perdedor atinge `SQLSTATE 23505` no índice único `wager_tx_provider_idempotency_uq`. O `MikroOrmUnitOfWork` traduz o `23505` para `UniqueConstraintViolationError` (erro da camada de aplicação, nunca tratado como transitório); o `ProcessWagerTransactionUseCase` captura esse erro, consulta a transação vencedora e responde deterministicamente `409 IDEMPOTENCY_CONFLICT` (ou *replay* caso o hash seja idêntico), nunca vazando `500`.

### ADR-05 — Política Estrita de Reversão Única (`REFUND` vs `ROLLBACK`)
- **Contexto:** A regra §7.4 proíbe reverter uma referência duas vezes pelo mesmo tipo, e o invariante global (§3) proíbe **duplicar créditos**. Se uma `BET` recebesse um `REFUND` (+crédito) e depois um `ROLLBACK` referenciando a mesma `BET` (+crédito), haveria crédito duplo.
- **Decisão:** O índice único parcial `wager_tx_single_reversal_uq` (`ON wager_transactions (reference_transaction_id) WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK')`) garante no banco que cada transação seja revertida com sucesso **no máximo uma única vez**. Caso seja necessário estornar um `REFUND`, envia-se um `ROLLBACK` referenciando o `externalTransactionId` do próprio `REFUND` (permitido pela §7.3, gerando um `DEBIT`).
- **Mais rígida que a §7.4:** A §7.4 proíbe apenas a segunda reversão **do mesmo tipo**; aqui, qualquer segunda reversão `PROCESSED` da mesma transação é recusada (`DUPLICATE_REVERSAL`), seja ela `REFUND` ou `ROLLBACK`. A escolha fecha no banco o crédito duplo `REFUND` + `ROLLBACK` sobre a mesma `BET`, que a leitura literal da §7.4 permitiria.
- **Efeito colateral aceito:** Estornar o estorno não "reabre" a aposta. Na sequência `BET → REFUND → ROLLBACK` do `REFUND`, o saldo volta ao valor pós-`BET`, mas o `REFUND` continua `PROCESSED` e ainda conta como reversão da `BET`: um novo `REFUND` dessa `BET` é rejeitado com `DUPLICATE_REVERSAL` e um `WIN` sobre ela com `REFERENCE_ALREADY_REVERSED`. Para liquidar a rodada nesse caso, o provedor envia o prêmio como `WIN` sem referência (§7.3) ou abre uma nova `BET`.

### ADR-06 — Transactional Outbox *Lane-Aware* e Worker de `PENDING_REFERENCE`
- **Outbox:** Eventos de integração (`WagerTransactionProcessed`, `WagerTransactionRejected`, `WagerTransactionFailed`, `WalletBalanceChanged`, `WagerTransactionPendingReference`) são gravados na mesma transação SQL da mudança financeira. O `OutboxPublisherWorker` faz *claim* ordenado por `seq` (`FOR UPDATE SKIP LOCKED` + `lease_until`), pulando carteiras já arrendadas por outra réplica ou em *backoff*, publica carteiras distintas em paralelo (mantendo sequência estrita dentro da mesma carteira com `MessageGroupId = walletId` e `MessageDeduplicationId = eventId`) e confirma o lote num único `UPDATE ... WHERE id IN (...)`.
- **Ordem FIFO com múltiplos publishers:** Além do `SKIP LOCKED`, o *claim* adquire `pg_try_advisory_xact_lock(hashtext('outbox_lane:' || aggregate_id))` por carteira. Assim, duas réplicas nunca publicam mensagens da mesma carteira ao mesmo tempo, e uma réplica não "passa à frente" de uma mensagem mais antiga ainda arrendada por outra.
- **Quarentena por `OUTBOX_MAX_ATTEMPTS` (default `15`):** Mensagens que falham voltam com *backoff* em `next_attempt_at`. Quando a mensagem mais antiga de uma carteira atinge `attempts >= OUTBOX_MAX_ATTEMPTS`, a carteira inteira fica em quarentena: nenhuma mensagem posterior dela é publicada, preservando a ordem para os consumidores. As demais carteiras seguem normalmente, e o `SystemCheckupService` sinaliza a quarentena. A liberação é operacional (ver *README*, seção 8).
- **Limitação conhecida — lease sem renovação:** O `lease_until` (`OUTBOX_LEASE_SECONDS`) é definido no *claim* e não é renovado durante a publicação. Se um lote demorar mais que o lease, outra réplica pode reassumir as mesmas mensagens; o efeito é publicação duplicada com o mesmo `eventId` (descartada pelo `MessageDeduplicationId` do SQS FIFO e idempotente para consumidores), sem perda de evento.
- **Referências Fora de Ordem (`PENDING_REFERENCE`):** Quando um `REFUND`/`ROLLBACK` chega antes da transação referenciada, persiste como `PENDING_REFERENCE` (`202 Accepted` no HTTP / `ack` no SQS). Quando a transação pai commita, ela adianta `next_attempt_at = NOW()` das dependentes (*nudge*), e o `PendingReferenceWorker` reprocessa com *backoff* exponencial + *jitter* até o limite `PENDING_REF_MAX_ATTEMPTS` / `PENDING_REF_TTL_SECONDS` (expirando como `REJECTED(REFERENCE_NOT_FOUND)` + evento na Outbox). Se a aplicação das regras a um candidato lançar erro **não transitório** (ex.: `WALLET_BALANCE_OVERFLOW`), o worker conta a tentativa em transação própria, com o mesmo *backoff*, e ao esgotar `PENDING_REF_MAX_ATTEMPTS` ou o TTL encerra a transação em `FAILED(PERMANENT_INFRASTRUCTURE_FAILURE)` + `WagerTransactionFailed` na Outbox, sem tocar saldo nem ledger. Erros transitórios (`lock_timeout`, queda de conexão) não contam tentativa: o candidato volta quando o lease expira. Uma falha num candidato nunca aborta o restante do lote.

### ADR-07 — Autenticação OIDC/JWKS (`ProviderIdentityPort`) e Isolamento Multi-Provedor
- **Decisão:** Conforme dimensionado na seção 2, não implementamos tabela própria de usuários/senhas. Definimos a porta `ProviderIdentityPort` acionada por um `AuthGuard` global *deny-by-default*:
  - **`AUTH_MODE=jwks`:** Valida criptograficamente JWTs `RS256` ou `ES256` (lista fechada; `none`/`HS*` recusados) emitidos por IdP externo (Keycloak/Zitadel via `client_credentials`) contra o endpoint JWKS (`jose`), exigindo `iss == AUTH_ISSUER` e `aud == AUTH_AUDIENCE` (as três variáveis são obrigatórias para processos com papel `api`), e extrai `provider_id` e escopos (`scope`). Testado ponta a ponta em `tests/integration/http-api-and-security.spec.ts`.
  - **`AUTH_MODE=noop`:** Modo explícito de avaliação rápida para desenvolvimento/docker local (suportando `Authorization: Bearer provider:<providerId>` para testar isolamento ou `backoffice` por padrão).
  - **Anti-IDOR & RBAC fail-closed:** Cada rota declara papel e escopo exigidos; token sem o escopo recebe `403`, nunca acesso por omissão. Provedores autenticados ficam restritos ao próprio `providerId` (`403` ao tentar submeter por outro provedor, `404` ao tentar inspecionar transação alheia) e não podem criar carteiras nem rodar reconciliação/`checkup` (exclusivos de `backoffice`). O header precisa ter exatamente `Bearer <token>`; segmentos extras retornam `401`.
  - **`providerId` reservado:** `internal` identifica as transações `OPENING` criadas pelo sistema na abertura de carteira. Ele é recusado na borda: no corpo da requisição (`400`) e como identidade de provedor no token (`403 RESERVED_PROVIDER_ID`), de modo que nenhuma rota de provedor alcança transações internas.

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
    PENDING_REFERENCE --> PROCESSED: Worker resolve após chegada da referência (Terminal)
    PENDING_REFERENCE --> REJECTED: Violação ou TTL/MaxAttempts esgotado (Terminal)
    PENDING_REFERENCE --> FAILED: Erro não transitório persistente até TTL/MaxAttempts (Terminal)
```

> **Papel do estado `FAILED` (§6.3):** `FAILED` marca falha permanente fora das regras de negócio, sem efeito em saldo nem ledger. O único caminho que o grava é o `PendingReferenceWorker`: um candidato `PENDING_REFERENCE` cuja aplicação das regras lança erro não transitório a cada tentativa (ex.: `WALLET_BALANCE_OVERFLOW` ao creditar um `WIN` numa carteira no teto de `NUMERIC(20,2)`) termina em `FAILED(PERMANENT_INFRASTRUCTURE_FAILURE)` ao esgotar `PENDING_REF_MAX_ATTEMPTS` ou `PENDING_REF_TTL_SECONDS`, com `WagerTransactionFailed` na Outbox; sem isso ele voltaria a cada lease para sempre. No caminho síncrono (HTTP/SQS) nenhuma transação vira `FAILED`, porque a falha acontece antes do `COMMIT` e sofre *rollback* completo, sem deixar linha a marcar. Toda linha `FAILED` pede investigação: o `SystemCheckupService` as conta em `TRANSACTION_LEDGER_COVERAGE.failedCount` (status `warn`). Falhas transitórias ou de infraestrutura ocorridas **antes do `COMMIT`** (queda de banco, pool esgotado, `lock_timeout` ou `statement_timeout`) disparam *rollback* atômico completo no PostgreSQL e respondem `503 Service Unavailable` no HTTP (com `Retry-After: 1`) ou *retry* com *backoff* na fila SQS, sem gravar linhas residuais.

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
| `DUPLICATE_REVERSAL` | Transação referenciada já possui reversão `PROCESSED` de qualquer tipo (`REFUND` ou `ROLLBACK`; ver ADR-05) | Não reenviar |
| `REFERENCE_ALREADY_REVERSED` | `WIN` aponta para uma `BET` que já sofreu `REFUND`/`ROLLBACK` `PROCESSED` (rodada anulada) | Não reenviar; a aposta já foi devolvida ao jogador |
| `PERMANENT_INFRASTRUCTURE_FAILURE` | Status `FAILED`: `PENDING_REFERENCE` falhou com erro não transitório até esgotar tentativas/TTL (ex.: crédito estouraria `NUMERIC(20,2)`) | Não reenviar; escalar para suporte operacional |

> **`WIN` sobre `BET` estornada:** Uma `BET` estornada por `REFUND`/`ROLLBACK` anula a rodada; creditar um prêmio sobre o valor já devolvido pagaria o jogador duas vezes. Por isso o `ProcessWagerTransactionUseCase` rejeita esse `WIN` com `REFERENCE_ALREADY_REVERSED` (`422`, com linha de auditoria). Enquanto a `BET` não for estornada, múltiplos `WIN` referenciando a mesma `BET` continuam aceitos (giros grátis, multiplicadores, jackpots): validar o resultado da rodada é responsabilidade do provedor.

### Mapeamento Semântico de Status HTTP (§9)

| Situação | Status HTTP | Cabeçalhos / Detalhes |
| :--- | :---: | :--- |
| Transação `PROCESSED` (inédita ou replay) | **`201 Created`** | `Idempotent-Replayed: false` ou `true` |
| Transação aceita em `PENDING_REFERENCE` | **`202 Accepted`** | `Idempotent-Replayed: false` ou `true` |
| Rejeição de negócio (`REJECTED` com `failureCode`) | **`422 Unprocessable Entity`** | Persiste auditoria e retorna `failureCode` + `balance` |
| Crédito estouraria `NUMERIC(20,2)` (`WALLET_BALANCE_OVERFLOW`) | **`422 Unprocessable Entity`** | **Exceção:** não persiste linha de auditoria, porque o valor resultante não cabe fisicamente na coluna; a transação inteira sofre *rollback* e o saldo fica intacto |
| Payload inválido, `number` JSON, JSON malformado, sem `Idempotency-Key` ou `providerId` reservado (`internal`) | **`400 Bad Request`** | Rejeitado na borda sem ocupar chave; resposta inclui `correlationId` |
| Sem token / token OIDC inválido (`AUTH_MODE=jwks`) | **`401 Unauthorized`** | Protegido pelo `AuthGuard` global |
| Escopo insuficiente, tentativa de IDOR entre provedores ou token com `providerId` reservado | **`403 Forbidden`** | Isolamento multi-provedor (`RESERVED_PROVIDER_ID`) |
| Carteira ou transação inexistente | **`404 Not Found`** | Normaliza UUID inválido para `404` |
| Mesma `Idempotency-Key` com payload divergente / wallet duplicada | **`409 Conflict`** | `IDEMPOTENCY_CONFLICT` / `WALLET_ALREADY_EXISTS` |
| Corpo acima de `32kb` | **`413 Payload Too Large`** | `PAYLOAD_TOO_LARGE` em JSON, tanto no Nginx quanto na instância direta |
| Rate limit excedido na borda Nginx | **`429 Too Many Requests`** | JSON padronizado + `Retry-After: 1` |
| Violação de invariante interna (`InvalidTransactionStateError`, `LedgerImbalanceError`) | **`500 Internal Server Error`** | Erro de programação, não de negócio; logado com `correlationId` e sem detalhes na resposta |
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
| **`messageId` repetido no Inbox com `payloadHash` divergente** | Tratado como conflito (`IDEMPOTENCY_CONFLICT`), sem tocar saldo/ledger, e encaminhado para a DLQ | `sqs-outbox-and-workers.spec.ts` (*routes SQS message to DLQ when duplicate messageId arrives with a mutated payloadHash*) |
| **Publicação da Outbox falha repetidamente** | *Backoff* por mensagem; ao atingir `OUTBOX_MAX_ATTEMPTS` a carteira entra em quarentena (nada posterior dela é publicado, preservando a ordem), as demais seguem e o checkup sinaliza | `sqs-outbox-and-workers.spec.ts` (*quarantines outbox lane after OUTBOX_MAX_ATTEMPTS is reached*) |
| **Recebimento de `SIGTERM` em deploy/scale-in** | `enableShutdownHooks()` aborta *long-polling* ocioso, aguarda mensagem em voo e devolve visibilidade (`0s`) das restantes | Parcial: `multi-process-and-chaos.spec.ts` encerra instâncias com `SIGTERM` e verifica que nada é perdido nem duplicado; a devolução de visibilidade em si não tem teste automatizado dedicado |
| **PostgreSQL ou SQS indisponível** | `/health/live` permanece `200` (sem *crash-loop*); `/health/ready` vai a `503` removendo do balanceamento | Sem teste automatizado dedicado ao `503` (verificado manualmente parando o container); `health-and-infra.spec.ts` cobre o caminho `200` contra PostgreSQL e SQS reais |

---

## 6. Segurança em Profundidade e `SystemCheckupService`

1. **Borda Nginx:** Limite de corpo (`32k`), ocultação de versão (`server_tokens off`), bloqueio externo de `/metrics` (`403`), *rate limiting* dedicado em reconciliação e respostas de erro da borda (`413`, `429`, `502`, `503`, `504`) padronizadas em JSON.
2. **Aplicação (RBAC + OAuth2 Scopes + Fail-Closed):** Catraca global *deny-by-default* (`APP_GUARD`), validação `zod` `.strict()`, normalização de UUIDs, headers defensivos (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`) e redação automática de tokens, cookies e valores monetários nos logs (`pino` `redact`, provado em `tests/unit/observability-redaction.spec.ts`). A autorização combina papéis (`provider`, `backoffice`) com escopos granulares OAuth2 (`wallets:write`, `wallets:read`, `wagering:write`, `wagering:read`, `ops:reconcile` e super-escopo `ops:backoffice`) de forma *fail-closed*; os endpoints `GET /wallets/:walletId` e `GET /wallets/:walletId/ledger` são restritos exclusivamente a `backoffice` com escopo `wallets:read` (evitando IDOR cross-provider).
3. **Containers:** Build multi-stage enxuto em Alpine atualizado (`bun install --frozen-lockfile --production`) rodando sob usuário não-privilegiado (`uid=1000(bun)`) com `dumb-init`, portas de infraestrutura vinculadas a `127.0.0.1` no `docker-compose.yml` e probe HTTP opcional (`WORKER_HEALTH_PORT`) para instâncias dedicadas de workers.
4. **Diagnóstico Contínuo (`SystemCheckupService` — `/ops/checkup` e `bun run checkup`):** Executa **7 verificações**. As seis consultas SQL rodam num único snapshot `REPEATABLE READ READ ONLY`, para que todas enxerguem o mesmo instante do banco mesmo com escrita concorrente:
   1. `WALLET_LEDGER_PARITY` — `wallets.balance == Σ(ledger)` em todas as carteiras;
   2. `LEDGER_CHAIN_CONTINUITY` — encadeamento `balance_before == balance_after` anterior e paridade do último lançamento com `(balance, version)` da carteira;
   3. `TRANSACTION_LEDGER_COVERAGE` — toda transação `PROCESSED` que movimenta saldo tem lançamento; alerta para `PENDING` há mais de 60s e para qualquer `FAILED`;
   4. `PENDING_REFERENCE_SLA` — pendências ativas e expiradas frente a `PENDING_REF_TTL_SECONDS`;
   5. `OUTBOX_PUBLISHER_LAG` — atraso da Outbox e carteiras em quarentena por `OUTBOX_MAX_ATTEMPTS`;
   6. `INBOX_STUCK_MESSAGES` — mensagens do Inbox recebidas e nunca concluídas;
   7. `SQS_DLQ_DEPTH` — profundidade da DLQ (mensagens visíveis e em voo), consultada no SQS fora do snapshot.

---

## 7. Limitações Conhecidas e Evolução para Produção

- **Escala Decimal Fixa (`2` casas):** Atende moedas de centavos (`BRL`, `USD`, `EUR`), conforme escopo da §6.1. Para suporte global completo (ex.: `JPY` com `0` casas ou `KWD` com `3` casas), a evolução natural é parametrizar a escala pela tabela ISO-4217 e `NUMERIC(20, 4)`.
- **Limite Físico de 1 *Hot Wallet* Síncrona:** Como cada mutação serializa no lock de linha do PostgreSQL, a vazão máxima de **uma única carteira quente** via HTTP é limitada por `1 / lock_hold_time` (~100–140 TPS localmente). No canal SQS, uma evolução de alta escala é agrupar múltiplas mensagens da mesma carteira recebidas num lote em uma única transação SQL.
- **Particionamento e Retenção:** Em produção contínua (dezenas de milhões de apostas/mês), `wallet_ledger_entries` e `wager_transactions` devem usar particionamento declarativo mensal no PostgreSQL, e `outbox_messages` / `inbox_messages` já processadas devem ter *job* de expurgo/arquivamento após a janela de retenção.
- **Janela de `VisibilityTimeout` em lotes SQS:** Lotes de até 10 mensagens são processados sequencialmente sob `VisibilityTimeout = 30s` (com `statement_timeout = 5s` e `lock_timeout = 2s`); caso um lote extremo exceda 30s e haja reentrega, `inbox_messages` + lock pessimista por carteira impedem qualquer duplicidade financeira, sendo a evolução natural um *heartbeat* (`ChangeMessageVisibility`) por mensagem.
- **Assimetria entre `WIN` e estornos fora de ordem:** `WIN` que chega depois de um `REFUND`/`ROLLBACK` `PROCESSED` da `BET` é rejeitado (`REFERENCE_ALREADY_REVERSED`), mas o contrário não: `REFUND` ou `ROLLBACK` da `BET` que chega depois de um `WIN` já processado é aceito e devolve a aposta sem desfazer o prêmio. O serviço não infere o resultado da rodada a partir da ordem de chegada; a coerência entre prêmio e estorno fica com o provedor, que pode enviar um `ROLLBACK` do `WIN` se quiser anulá-lo (sujeito a `REVERSAL_INSUFFICIENT_FUNDS`, §7.9).
- **`WIN` sem transação referenciada e Reversão Única:** `WIN` sem referência é suportado intencionalmente para prêmios promocionais/jackpots (§7.3), e a reversão única por transação (`wager_tx_single_reversal_uq`) protege contra dupla devolução (`REFUND` + `ROLLBACK` sobre a mesma `BET`).
- **UUIDv7 em Escala Bilionária:** Migrar PKs UUIDv4 para `Bun.randomUUIDv7()` ordenado no tempo junto ao particionamento mensal para reduzir *page splits* em B-Tree.
