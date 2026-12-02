# Distributed Wagering Processor — Jungle Gaming Backend Challenge

Processador financeiro distribuído de apostas B2B (*iGaming*) construído com **Bun 1.x**, **TypeScript (`strict`)**, **NestJS 11**, **MikroORM 6**, **PostgreSQL 17** e **AWS SQS FIFO (MiniStack)**.

O serviço processa operações de rodada (`BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK`) recebidas simultaneamente via **HTTP** e **AWS SQS**, mantendo precisão monetária exata, saldo nunca negativo, idempotência persistente, consistência estrita entre saldo materializado e *ledger* imutável, tolerância a mensagens fora de ordem (`PENDING_REFERENCE`) e publicação transacional de eventos (*Transactional Outbox*) mesmo sob **múltiplas instâncias concorrentes e falhas abruptas de processo**.

- 📄 **Enunciado original preservado:** [`docs/CHALLENGE.md`](./docs/CHALLENGE.md)
- 🏛️ **Decisões arquiteturais, ADRs, matriz de falhas e trade-offs:** [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- 📊 **Relatório experimental de carga e contenção (*Before × After*):** [`docs/LOAD_TEST.md`](./docs/LOAD_TEST.md)

---

## Sumário

1. [Arquitetura em Alto Nível](#1-arquitetura-em-alto-nível)
2. [Como Rodar (Quick Start com Docker Compose)](#2-como-rodar-quick-start-com-docker-compose)
3. [Desenvolvimento Local (Infra em Docker + App no Host)](#3-desenvolvimento-local-infra-em-docker--app-no-host)
4. [Comandos de Teste, Qualidade e Carga](#4-comandos-de-teste-qualidade-e-carga)
5. [API HTTP e Exemplos Práticos (`cURL`)](#5-api-http-e-exemplos-práticos-curl)
6. [Processamento Assíncrono via AWS SQS](#6-processamento-assíncrono-via-aws-sqs)
7. [Estrutura do Repositório](#7-estrutura-do-repositório)
8. [Variáveis de Ambiente](#8-variáveis-de-ambiente)

---

## 1. Arquitetura em Alto Nível

```mermaid
flowchart LR
    P["Provedores de Jogo"] -->|"HTTP POST + Idempotency-Key"| LB["Nginx (:8080)"]
    P -->|"SQS FIFO"| Q["wager-transactions.fifo"]
    LB --> A1["app-1 (API + Workers)"]
    LB --> A2["app-2 (API + Workers)"]
    LB --> A3["app-3 (API + Workers)"]
    Q --> A1 & A2 & A3
    A1 & A2 & A3 -->|"1 Transação SQL Atômica"| DB[("PostgreSQL 17")]
    DB -->|"Outbox Worker (SKIP LOCKED)"| EV["wagering-events.fifo"]
    Q -->|"Falha Permanente / Max Retries"| DLQ["wager-transactions-dlq.fifo"]
```

### Garantias Principais
- **Precisão Monetária Estrita:** `Money` imutável baseado em `decimal.js` (escala fixa de `2` casas decimais), colunas `NUMERIC(20,2)` no PostgreSQL e contratos JSON sempre em string decimal (`"25.00"`). Guardrail automatizado (`bun run check:money`) bloqueia qualquer uso de `parseFloat`/`number` em fluxos monetários.
- **Unidade de Concorrência por Carteira:** Lock pessimista de linha (`SELECT ... FOR UPDATE` com `lock_timeout` configurável) por `walletId` — zero lock global, permitindo paralelismo livre entre jogadores distintos e serialização determinística em *hot wallets* através de 3+ instâncias.
- **Defesa em Profundidade no Banco de Dados:** `CHECK (balance >= 0)`, índices únicos escopados por provedor, índice único parcial impedindo dupla reversão sobre a mesma transação, *triggers* bloqueando `UPDATE`/`DELETE` no `wallet_ledger_entries` e *constraint trigger* `DEFERRABLE INITIALLY DEFERRED` garantindo no `COMMIT` a paridade entre `wallets.balance` e o *ledger*.
- **Idempotência Persistente e Replay Fiel:** Chave `(provider_id, idempotency_key)` com `payload_hash` SHA-256 sobre JSON canônico dos campos de negócio. Replays idênticos retornam o resultado original incluindo o `observed_balance` exato registrado no momento da execução; payloads divergentes para a mesma chave retornam `409 Conflict`.
- **Segurança e Diagnóstico Contínuo:** Catraca global *deny-by-default* (`AuthGuard` com suporte a OIDC/JWKS externo ou `AUTH_MODE=noop` explícito para avaliação local), containers *non-root*, redação automática de credenciais/valores financeiros nos logs JSON (`pino`) e health checks separados (`/health/live` vs `/health/ready`).

---

## 2. Como Rodar (Quick Start com Docker Compose)

### Pré-requisitos
- **Docker** (v24+) e **Docker Compose** (v2+)

### Subir a stack completa (PostgreSQL 17 + MiniStack SQS + Migrations + 3 Réplicas + Nginx)

```bash
docker compose up -d --build
```

O comando acima provisiona automaticamente:
1. **`postgres`** (`:5432`) — PostgreSQL 17 Alpine com healthcheck;
2. **`ministack`** (`:4566`) — Emulador leve compatível com AWS SQS FIFO;
3. **`sqs-init`** — Cria idempotentemente `wager-transactions-dlq.fifo`, `wager-transactions.fifo` (com *RedrivePolicy*) e `wagering-events.fifo`;
4. **`migrator`** — Executa todas as migrations SQL transacionais (`up`);
5. **`app-1`, `app-2`, `app-3`** — Três instâncias independentes rodando sob usuário não-privilegiado (`USER bun`);
6. **`nginx`** (`:8080`) — Balanceador de carga (`least_conn`), proteção de payload (`32k`) e rate-limit de borda.

### Verificar saúde da stack

```bash
curl -s http://localhost:8080/health/live
curl -s http://localhost:8080/health/ready
```

### Acompanhar logs estruturados e encerrar

```bash
docker compose logs -f app-1 app-2 app-3
docker compose down -v
```

---

## 3. Desenvolvimento Local (Infra em Docker + App no Host)

Caso queira rodar a aplicação e a suíte de testes diretamente no host com **Bun 1.x**:

```bash
# 1. Copiar variáveis de ambiente padrão
cp .env.example .env

# 2. Instalar dependências
bun install

# 3. Subir apenas PostgreSQL + MiniStack + criação das filas SQS FIFO
bun run infra:up

# 4. Aplicar migrations no banco local
bun run migration:up

# 5. Iniciar a aplicação em modo watch (porta 3000)
bun run start:dev
```

---

## 4. Comandos de Teste, Qualidade e Carga

Todos os testes de integração e concorrência executam contra **PostgreSQL e SQS reais em containers** (sem mocks de banco ou fila). Cada execução cria um banco descartável com as migrations aplicadas (`tests/support/isolated-database.preload.ts`) e o remove ao final, então as suítes podem rodar com a stack completa no ar sem disputar Outbox/Inbox com as réplicas:

| Comando | O que executa |
| :--- | :--- |
| `bun run check` | Gate rápido: `typecheck` + `check:money` + testes de arquitetura + testes unitários |
| `bun run typecheck` | Verificação estrita do TypeScript (`tsc --noEmit`) |
| `bun run check:money` | Guardrail estático contra `parseFloat` / `number` em caminhos monetários |
| `bun run test:arch` | Garante pureza de `src/domain` e `src/application` + cobertura de `@Public()` |
| `bun run test:unit` | Testes unitários de `Money`, `Wallet`, `WalletLedgerEntry`, `WagerTransaction`, `Inbox`/`Outbox` |
| `bun run test:integration` | Migrations `up/down`, constraints SQL, atomicidade transacional, Inbox/Outbox e DLQ |
| `bun run test:concurrency` | Os 8 cenários obrigatórios de corrida real (50× paralelo, `100` vs `2×80`, ≥3 processos, `SIGKILL`) |
| `bun run test:all` | Executa todas as suítes (`unit` + `architecture` + `integration` + `concurrency`) |
| `bun run checkup` | Roda as 7 verificações globais de invariantes (paridade saldo × ledger, cadeia do ledger, cobertura de transações, pendências, Outbox, Inbox e DLQ) |
| `bun run test:load` | Executa bateria de carga (carteiras distribuídas + *hot wallet*) com reconciliação final |

---

## 5. API HTTP e Exemplos Práticos (`cURL`)

> **Nota sobre Autenticação (`AUTH_MODE`):** Por padrão no `.env.example` e no `docker-compose.yml`, `AUTH_MODE=noop` está habilitado para facilitar a avaliação imediata dos fluxos financeiros (aceitando requisições sem header ou `Authorization: Bearer backoffice` para operações de backoffice — incluindo criação/leitura de carteiras e `/ledger` — e `Authorization: Bearer provider:provider-a` para simular isolamento por provedor em `/wagering/transactions`). Em containers com `NODE_ENV=production`, `AUTH_MODE=noop` exige o opt-in explícito `ALLOW_INSECURE_NOOP_AUTH=true` (já configurado no `docker-compose.yml` apenas para o modo demo local) e `DATABASE_URL` explícita. Para validação OIDC real via JWKS (Keycloak/Zitadel), basta definir `AUTH_MODE=jwks`, `AUTH_JWKS_URI`, `AUTH_ISSUER` e `AUTH_AUDIENCE`. Veja detalhes na seção 2 de [`ARCHITECTURE.md`](./ARCHITECTURE.md).

Assumindo `BASE_URL=http://localhost:8080` (via Docker Compose) ou `http://localhost:3000` (local):

### 5.0 Documentação Interativa (Swagger / OpenAPI 3)

Todas as rotas, DTOs, headers (`Idempotency-Key`, `X-Correlation-Id`, `Idempotent-Replayed`), autenticação Bearer e códigos de erro estão descritos em OpenAPI 3:

- **Swagger UI:** <http://localhost:8080/docs>
- **Schema JSON:** <http://localhost:8080/docs-json> (YAML em `/docs-yaml`)

Use o botão **Authorize** com `backoffice` ou `provider:provider-a` (modo `noop`) ou com um JWT real (modo `jwks`). A documentação é pública, mas as chamadas *Try it out* passam pela mesma autenticação e RBAC de qualquer cliente. Ligada por padrão fora de produção; em `NODE_ENV=production` só com `SWAGGER_ENABLED=true` (já definido no `docker-compose.yml` para o demo). O teste `tests/architecture/openapi-contract.spec.ts` garante que toda rota real está documentada com seus status.

### 5.1 Criar uma Carteira (`POST /wallets`)
Quando `initialBalance > 0`, cria atomicamente uma transação interna `OPENING` e o respectivo lançamento `CREDIT` no ledger:

```bash
curl -i -X POST http://localhost:8080/wallets \
  -H "Content-Type: application/json" \
  -d '{
    "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
    "initialBalance": { "amount": "1000.00", "currency": "BRL" }
  }'
```

### 5.2 Submeter Transação de Aposta (`POST /wagering/transactions`)
O header `Idempotency-Key` é obrigatório. Reenviar o mesmo payload com a mesma chave retorna o resultado original (`idempotentReplay: true`) e o saldo observado na época; reenviar com payload divergente retorna `409 Conflict`:

```bash
curl -i -X POST http://localhost:8080/wagering/transactions \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: provider-a:transaction-123" \
  -d '{
    "providerId": "provider-a",
    "externalTransactionId": "transaction-123",
    "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
    "walletId": "<WALLET_ID>",
    "roundId": "round-987",
    "gameId": "fortune-chimp",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }'
```

### 5.3 Consultar Carteira, Extrato (*Ledger*) e Transações

> **RBAC:** `GET /wallets/:walletId` e `GET /wallets/:walletId/ledger` exigem papel `backoffice` com escopo `wallets:read` (no modo `noop`, envie sem header ou com `-H "Authorization: Bearer backoffice"`).

```bash
# Saldo materializado e versão atual da carteira (backoffice)
curl -s http://localhost:8080/wallets/<WALLET_ID>

# Extrato imutável paginado por cursor opaco (backoffice)
curl -s "http://localhost:8080/wallets/<WALLET_ID>/ledger?limit=50"

# Consulta de transação por ID interno ou por chave externa do provedor
curl -s http://localhost:8080/wagering/transactions/<TRANSACTION_ID>
curl -s http://localhost:8080/providers/provider-a/wagering/transactions/transaction-123
```

### 5.4 Auditoria e Reconciliação Contábil (`POST /wallets/:walletId/reconciliation`)
Recalcula o saldo somando todo o *ledger* histórico da carteira e confronta com o saldo materializado (nunca corrige divergências silenciosamente — registra em log estruturado, incrementa métrica de divergência e sinaliza na resposta):

```bash
curl -s -X POST http://localhost:8080/wallets/<WALLET_ID>/reconciliation
```

### 5.5 Health Checks, Checkup Global de Invariantes e Métricas

```bash
curl -s http://localhost:8080/health/live
curl -s http://localhost:8080/health/ready
curl -s http://localhost:8080/ops/checkup   # 7 verificações globais: saldo×ledger, cadeia, cobertura, pendências, Outbox, Inbox e DLQ
curl -s http://localhost:3000/metrics       # exposto internamente nas instâncias (bloqueado no Nginx público com 403)
```

---

## 6. Processamento Assíncrono via AWS SQS

O consumidor SQS escuta `wager-transactions.fifo` reutilizando **exatamente o mesmo Use Case** da porta HTTP:
- Deduplica entregas via tabela `inbox_messages` `(consumer_name, message_id)` na mesma transação SQL;
- Executa `DeleteMessage` (`ack`) **somente após a confirmação do `COMMIT`**;
- Rejeições de negócio são persistidas e confirmadas (`ack`); falhas transitórias sofrem *retry* com *backoff*; payloads inválidos ou mensagens que esgotam `maxReceiveCount` seguem para `wager-transactions-dlq.fifo`;
- No recebimento de `SIGTERM`, encerra a captura de novas mensagens e conclui com segurança o lote em andamento antes de fechar o pool do banco.

Formato esperado na fila `wager-transactions.fifo`:

```json
{
  "messageId": "msg-123",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": {
    "providerId": "provider-a",
    "externalTransactionId": "transaction-123",
    "idempotencyKey": "provider-a:transaction-123",
    "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
    "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
    "roundId": "round-987",
    "gameId": "fortune-chimp",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
```

---

## 7. Estrutura do Repositório

```text
├── docs/
│   └── CHALLENGE.md               # Enunciado original oficial da Jungle Gaming
├── docker/
│   └── nginx/nginx.conf           # Balanceador para as 3 réplicas + limites de borda
├── scripts/
│   ├── check-money.ts             # Guardrail estático contra float/number monetário
│   ├── init-sqs.ts                # Bootstrap idempotente das filas FIFO e DLQ
│   ├── migrate.ts                 # Runner de migrations versionadas (up / down)
│   ├── run-checkup.ts             # CLI de auditoria operacional de invariantes
│   └── load-test.ts               # Runner de carga e concorrência
├── src/
│   ├── domain/                    # Núcleo DDD 100% puro (sem NestJS, ORM ou SDKs)
│   │   ├── shared/                # Money, IntegrationEvent<T>, FailureCode, CanonicalHash
│   │   ├── wallet/                # Wallet (Aggregate Root) e WalletLedgerEntry (imutável)
│   │   ├── wagering/              # WagerTransaction e eventos concretos de integração
│   │   └── messaging/             # InboxMessage e OutboxMessage
│   ├── application/               # Use cases e portas hexagonais (interfaces puras)
│   ├── infrastructure/            # Adaptadores: MikroORM/PostgreSQL, SQS, Auth JWKS, Pino, Prometheus
│   └── presentation/              # Controllers HTTP, AuthGuard global, filtros, middlewares e OpenAPI
├── tests/
│   ├── unit/                      # Testes unitários do domínio
│   ├── architecture/              # Testes automatizados de fronteiras e segurança de rotas
│   ├── integration/               # Testes reais com PostgreSQL e SQS
│   └── concurrency/               # Corridas multi-instância e recuperação de falhas
├── ARCHITECTURE.md                # ADRs, modelo de concorrência, schema e limitações
├── Dockerfile                     # Build multi-stage Alpine rodando como non-root
└── docker-compose.yml             # Orquestração completa multi-instância
```

---

## 8. Variáveis de Ambiente

Consulte [`.env.example`](./.env.example) para a lista completa. Principais parâmetros:

| Variável | Default | Descrição |
| :--- | :--- | :--- |
| `PORT` | `3000` | Porta HTTP da instância |
| `APP_ROLES` | `api,consumer,outbox,pending-ref` | Papéis ativos no processo (permite escalar API e workers juntos ou separados) |
| `DATABASE_URL` | `postgresql://wagering:wagering_secret@localhost:5432/wagering_db` | String de conexão do PostgreSQL |
| `DB_LOCK_TIMEOUT_MS` | `2000` | Timeout máximo aguardando lock pessimista de carteira |
| `DB_STATEMENT_TIMEOUT_MS` | `5000` | `statement_timeout` aplicado a cada transação |
| `SQS_ENDPOINT` | `http://localhost:4566` | Endpoint do MiniStack / LocalStack / AWS SQS |
| `SQS_MAX_RECEIVE_COUNT` | `5` | Entregas antes de a mensagem seguir para a DLQ |
| `SQS_VISIBILITY_TIMEOUT_SECONDS` | `30` | `VisibilityTimeout` usado no consumo de `wager-transactions.fifo` |
| `OUTBOX_LEASE_SECONDS` | `30` | Duração do lease de um lote reivindicado pelo publisher da Outbox (não é renovado) |
| `OUTBOX_MAX_ATTEMPTS` | `15` | Tentativas de publicação antes de a carteira entrar em quarentena na Outbox |
| `PENDING_REF_LEASE_SECONDS` | `15` | Lease de cada `PENDING_REFERENCE` reivindicada pelo worker |
| `PENDING_REF_MAX_ATTEMPTS` | `10` | Tentativas antes de rejeitar com `REFERENCE_NOT_FOUND` (ou encerrar em `FAILED` se o erro for não transitório) |
| `PENDING_REF_TTL_SECONDS` | `1800` | Idade máxima de uma `PENDING_REFERENCE` antes de expirar |
| `AUTH_MODE` | `noop` | `jwks` (validação OIDC externa via JWKS; exige `AUTH_JWKS_URI`, `AUTH_ISSUER` e `AUTH_AUDIENCE` em processos com papel `api`) ou `noop` (atalho explícito de dev/teste; em `NODE_ENV=production` requer `ALLOW_INSECURE_NOOP_AUTH=true`) |
| `ALLOW_INSECURE_NOOP_AUTH` | `false` | Opt-in explícito para permitir `AUTH_MODE=noop` com `NODE_ENV=production` (usado apenas no demo em containers) |
| `WORKER_HEALTH_PORT` | *(opcional)* | Porta HTTP mínima (`/health/live`, `/health/ready`) para instâncias dedicadas de workers sem `api` em `APP_ROLES` |
| `SUPPORTED_CURRENCIES` | `BRL,USD,EUR` | Lista ISO-4217 habilitada |
| `SWAGGER_ENABLED` | `true` fora de produção, `false` com `NODE_ENV=production` | Expõe Swagger UI em `/docs` e o schema OpenAPI em `/docs-json` (somente em processos com papel `api`) |

### Operação: liberar uma carteira em quarentena na Outbox

Quando a mensagem mais antiga de uma carteira falha `OUTBOX_MAX_ATTEMPTS` vezes, os eventos daquela carteira param de ser publicados (para não quebrar a ordem) e o check `OUTBOX_PUBLISHER_LAG` do `/ops/checkup` vai a `fail` com `quarantinedCount > 0`. As outras carteiras não são afetadas.

1. **Identificar a mensagem bloqueante:**

   ```sql
   SELECT id, aggregate_id AS wallet_id, event_type, attempts, next_attempt_at, occurred_at
     FROM outbox_messages
    WHERE published_at IS NULL AND attempts >= 15  -- valor de OUTBOX_MAX_ATTEMPTS
    ORDER BY aggregate_id, seq;
   ```

2. **Corrigir a causa raiz** usando os logs do publisher (`docker compose logs app-1 app-2 app-3`), por exemplo fila de eventos inexistente, credenciais ou permissão no SQS.
3. **Liberar a carteira** zerando as tentativas da mensagem bloqueante (o publisher volta a pegá-la no próximo ciclo, na ordem original):

   ```sql
   UPDATE outbox_messages
      SET attempts = 0, next_attempt_at = NOW(), lease_until = NULL
    WHERE id = '<ID_DA_MENSAGEM>' AND published_at IS NULL;
   ```

4. Rodar `bun run checkup` (ou `GET /ops/checkup`) e confirmar que `OUTBOX_PUBLISHER_LAG` voltou a `pass`.

No Docker Compose, o `psql` pode ser aberto com `docker compose exec postgres psql -U wagering -d wagering_db`.
