# Architecture & Design Decisions — Distributed Wagering Processor

Este documento registra as decisões de arquitetura (ADRs), os trade-offs assumidos, o modelo de concorrência e segurança, a matriz de falhas e as limitações conhecidas do sistema.

---

## 1. Visão Arquitetural (DDD + Hexagonal)

O projeto separa estritamente regras financeiras de detalhes de transporte e persistência:

1. **`src/domain` (Puro):** Encapsula `Money`, `Wallet`, `WalletLedgerEntry`, `WagerTransaction`, `InboxMessage`, `OutboxMessage` e a hierarquia `IntegrationEvent<T>`. Construtores `private` com *factories* explícitas (`create`/`open`/`from` para comandos novos; `rehydrate` para reconstrução sem revalidar transições). Testado por `tests/architecture/domain-purity.spec.ts` para impedir importações de NestJS, MikroORM ou AWS SDK.
2. **`src/application`:** Orquestra os casos de uso (`OpenWallet`, `ProcessWagerTransaction`, `ReconcileWallet`, `SystemCheckup`) através de portas (`UnitOfWorkPort`, repositórios e `ProviderIdentityPort`). HTTP e SQS convergem para o mesmo caso de uso.
3. **`src/infrastructure`:** Implementa adaptadores MikroORM (`PostgreSqlDriver` com schemas externos às classes de domínio), cliente SQS, validação OIDC/JWKS (`jose`), logs estruturados (`pino` + `AsyncLocalStorage`) e métricas Prometheus (`prom-client`).
4. **`src/presentation`:** Casca HTTP NestJS com catraca global *deny-by-default* (`AuthGuard`), propagação de `X-Correlation-Id` e mapeamento determinístico de status HTTP.

---

## 2. Principais Decisões Técnicas (ADRs)

### ADR-01 — Representação Monetária (`Money` + `NUMERIC(20,2)`)
- **Decisão:** Uso de `decimal.js` encapsulado no Value Object imutável `Money` (escala fixa de 2 casas, `ROUND_HALF_EVEN`), persistido em colunas `NUMERIC(20,2)` lidas como `string` pelo driver `pg`, e trafegado em contratos JSON exclusivamente como `{ "amount": "25.00", "currency": "BRL" }`.
- **Por quê:** Elimina erros de representação binária IEEE-754 (`0.1 + 0.2 !== 0.3`) e cumpre integralmente a restrição inviolável #1, validada pelo script `scripts/check-money.ts`.

### ADR-02 — Escolha do ORM (MikroORM 6 com `EntitySchema` externo)
- **Decisão:** Adotamos **MikroORM 6** (`@mikro-orm/postgresql`) usando `EntitySchema` fora de `src/domain` e controle explícito de transação/lock.
- **Por quê:** O MikroORM oferece *Unit of Work* explícito, gerenciamento previsível de transações (`em.transactional()`) e modos de lock pessimista nativos, sem poluir as entidades de domínio com decorators de infraestrutura.

### ADR-03 — Concorrência por Carteira (`SELECT ... FOR UPDATE`)
- **Decisão:** Lock pessimista em nível de linha na tabela `wallets` (`SELECT ... FOR UPDATE` com `lock_timeout = 2000ms` em `READ COMMITTED`), tendo `walletId` como única unidade de contenção, somado a `version` monotônica (incrementada apenas quando o saldo muda).
- **Trade-off:** Em *hot wallets* (dezenas de apostas simultâneas na mesma carteira), *optimistic locking* gera tempestade de abortos e retries; o lock pessimista enfileira as mutações da mesma carteira no PostgreSQL em poucos milissegundos sem bloquear outras carteiras e sem risco de *deadlock* (ordem única de lock: `wallet -> wager_transaction`).

### ADR-04 — Idempotência Persistente e `observed_balance`
- **Decisão:** Chave única `(provider_id, idempotency_key)` avaliada dentro da transação após o lock da carteira, acompanhada de `payload_hash` (`sha256` sobre JSON canônico ordenado apenas dos campos de negócio) e da coluna `observed_balance`.
- **Por quê:** Permite distinguir com precisão *replay* idêntico (retornando o saldo exato observado na época da execução original, conforme §7.7) de reuso indevido de chave com payload diferente (`409 Conflict`), além de isolar namespaces entre provedores distintos.

### ADR-05 — Autenticação e Isolamento entre Provedores (§2)
- **Decisão:** Ponto de extensão explícito `ProviderIdentityPort` acionado por um `AuthGuard` global *deny-by-default* (apenas `/health/live`, `/health/ready` e `/metrics` interno recebem `@Public()`). Suporta validação OIDC/JWKS externa (`AUTH_MODE=jwks`, ex.: Keycloak/Zitadel via `client_credentials`) e modo explícito de avaliação local (`AUTH_MODE=noop`).
- **Por quê:** Respeita o dimensionamento de timebox da seção 2 sem recorrer a autenticação artesanal, garantindo proteção contra IDOR entre provedores (`provider-a` nunca acessa nem colide chaves com `provider-b`).

### ADR-06 — Emulador SQS (MiniStack)
- **Decisão:** Uso do **MiniStack** no `docker-compose.yml` para emulação local das filas AWS SQS FIFO (`wager-transactions.fifo`, `wager-transactions-dlq.fifo` e `wagering-events.fifo`), mantendo 100% de compatibilidade com `@aws-sdk/client-sqs` (LocalStack ou AWS real funcionam apenas trocando `SQS_ENDPOINT`).

---

## 3. Segurança e Confiabilidade em Camadas (Defesa em Profundidade)

- **Schema PostgreSQL:** Constraints `CHECK (balance >= 0)`, unicidade de reversão por referência, triggers append-only em `wallet_ledger_entries` e constraint trigger `DEFERRABLE` conferindo paridade saldo × ledger no `COMMIT`.
- **Operação de Containers:** Imagem Alpine atualizada, execução **non-root** (`USER bun`) e `dumb-init` para propagação limpa de `SIGTERM`.
- **Sigilo nos Logs:** Redação estrutural no `pino` impedindo vazamento de tokens `Authorization` e payloads monetários completos nos logs JSON.
- **Health Checks Separados:** `/health/live` isolado de falhas externas para evitar *crash-loop* desnecessário das réplicas; `/health/ready` validando PostgreSQL e SQS com timeout curto.

---

## 4. Limitações Conhecidas e Evoluções Futuras

- **Escala Decimal Fixa (2 casas):** Conforme especificado na seção 6.1, o modelo opera com 2 casas decimais fixas (adequado para `BRL`, `USD`, `EUR`, mas exigiria tabela de escala ISO-4217 para moedas de 0 ou 3 casas como `JPY` ou `KWD`).
- **Throughput de *Hot Wallet* Síncrona:** Limitado fisicamente pelo tempo de retenção do lock da linha no PostgreSQL (`TPS_max ≈ 1 / lock_hold_time`).
- **Particionamento Histórico:** Em volume massivo de produção, `wallet_ledger_entries` e `outbox_messages` devem ser particionadas por intervalo temporal com política de retenção/arquivamento das mensagens já publicadas.
