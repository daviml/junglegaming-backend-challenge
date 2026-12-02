# Relatório de Teste de Carga e Contenção (`bun run test:load`)

Este relatório documenta o ambiente, a metodologia experimental, os resultados medidos antes e depois das otimizações guiadas por dados, a análise de gargalos e a verificação final de invariantes contábeis do **Distributed Wagering Processor**.

---

## 1. Ambiente de Execução

Todos os containers (`postgres:17-alpine`, `ministackorg/ministack`, `app-1`, `app-2`, `app-3` e `nginx:1.27-alpine`) e o gerador de carga (`scripts/load-test.ts`) executaram **na mesma máquina local** (compartilhando CPU, loopback e I/O de disco):

| Item | Especificação Medida |
| :--- | :--- |
| **Sistema Operacional** | Linux `7.0.0-44-generic` (x86_64) |
| **Processador** | 13th Gen Intel(R) Core(TM) i5-1335U (`12` núcleos lógicos) |
| **Memória RAM** | `15.31 GB` total (~`4.82 GB` livres durante o teste) |
| **Runtime do Gerador e Réplicas** | Bun `1.4.5` (`oven/bun:1-alpine` nos containers *non-root*) |
| **Topologia Alvo** | `Nginx (:8080, least_conn)` → `3` réplicas (`app-1..3`), cada uma com `API + Consumer + Outbox + PendingRef` |
| **Banco & Mensageria** | PostgreSQL `17` + MiniStack (`SQS FIFO`) em Docker Compose |

### Como Reproduzir

```bash
docker compose up -d --build --wait
bun run test:load
```

---

## 2. Metodologia Experimental (4 Fases)

O script [`scripts/load-test.ts`](../scripts/load-test.ts) executa em *closed-loop* com *worker pool* concorrente:

1. **Aquecimento (*Warmup*):** 15 transações sequenciais para aquecer JIT, pools TCP/keep-alive do Nginx e conexões do PostgreSQL.
2. **Fase 1 — Carteiras Distribuídas (HTTP):** `1.200` transações mistas (`BET`, `WIN`, `LOSS`) distribuídas sobre **`40` carteiras independentes** com **`32` workers simultâneos** (baixa contenção de linha, medindo escalabilidade entre as 3 réplicas).
3. **Fase 2 — Contenção Extrema em *Hot Wallet* Única (HTTP):** `400` operações simultâneas com **`32` workers** batendo em **uma única carteira** (`1.500,00 BRL` iniciais), misturando `BET`, `WIN`, *replays* idempotentes (`10%` do tráfego com a mesma `Idempotency-Key`) e rejeições de negócio (`422 INSUFFICIENT_FUNDS` quando o saldo esgota).
4. **Fase 3 — Ingestão Assíncrona SQS FIFO + Drenagem Completa da Outbox:** Envio concorrente de `200` comandos em `wager-transactions.fifo` distribuídos em `20` carteiras, cronometrando até que todas as transações de cauda estejam `PROCESSED` no PostgreSQL **e** `pendingOutbox == 0` no `SystemCheckup`.
5. **Fase 4 — Auditoria Contábil Global:** Executa `POST /wallets/:walletId/reconciliation` em **100% das 62 carteiras** criadas no teste + `GET /ops/checkup` auditando todas as carteiras históricas do banco.

---

## 3. Resultados Medidos

### 3.1 HTTP Síncrono e Assíncrono (Cluster Otimizado — *Lane-Aware Outbox*)

| Cenário | Volume | Concorrência | Vazão | p50 | p95 | p99 | Max | Status HTTP / Resultado | Erros Inesperados |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Fase 1: Carteiras Distribuídas (40 wallets)** | 1.200 req | 32 VUs | **243,49 req/s** *(382,28 req/s sem dreno simultâneo)* | 124,36 ms | 205,37 ms | 263,62 ms | 335,13 ms | `1.200 × 201` | **0 (0,00%)** |
| **Fase 2: *Hot Wallet* Única (1 wallet)** | 400 req | 32 VUs | **101,65 req/s** | 345,59 ms | 556,14 ms | 582,52 ms | 601,54 ms | `348 × 201`, `52 × 422` | **0 (0,00%)** |
| **Fase 3: SQS FIFO + Dreno Total Outbox** | 200 cmd (+ ~3.500 eventos Outbox) | 16 writers + 3 réplicas | **47,14 cmd/s** *(dreno completo em 4,24 s)* | — | — | — | — | Pico `outbox_lag`: `5,84 s` → final **`0,00 s`** | **0 DLQ** |

### 3.2 Reconciliação e `SystemCheckup` Pós-Carga
- **Carteiras do teste reconciliadas via `POST /wallets/:id/reconciliation`:** `62 / 62` (`allConsistent: true`, `difference = 0.00 BRL`).
- **Auditoria global `GET /ops/checkup` ao término** (as 7 verificações do `SystemCheckupService`, consultadas logo após `bun run test:load` numa stack recém-criada, por isso o banco contém só as `62` carteiras do teste):
  - `overallStatus`: **`healthy`**
  - `WALLET_LEDGER_PARITY`: **`pass`** (`62` carteiras auditadas, `0` divergências)
  - `LEDGER_CHAIN_CONTINUITY`: **`pass`** (`brokenLinks = 0`, `tailMismatches = 0`)
  - `TRANSACTION_LEDGER_COVERAGE`: **`pass`** (`processedWithoutLedger = 0`, `stuckPendingCount = 0`, `failedCount = 0`)
  - `PENDING_REFERENCE_SLA`: **`pass`** (`activePending = 0`, `expiredPending = 0`)
  - `OUTBOX_PUBLISHER_LAG`: **`pass`** (`pendingOutbox = 0`, `maxLagSeconds = 0`, `quarantinedCount = 0`)
  - `INBOX_STUCK_MESSAGES`: **`pass`** (`staleUnprocessed = 0`)
  - `SQS_DLQ_DEPTH`: **`pass`** (`visibleMessages = 0`, `inFlightMessages = 0`)

---

## 4. O que o Experimento Encontrou e Otimizou (*Before × After*)

Executar o experimento contra a infraestrutura real revelou dois gargalos concretos que não aparecem em testes unitários, ambos corrigidos e medidos:

### Achado 1 — Contrato HTML vs JSON no Rate Limit de Borda (Nginx `429`)
- **Sintoma na 1ª execução:** Ao disparar `62` chamadas seguidas em `POST /wallets/:id/reconciliation`, a zona `reconcile_limit` do Nginx atuou como esperado (`429 Too Many Requests`), porém devolveu a página HTML padrão do Nginx (`<html>...`), quebrando o parser JSON do cliente.
- **Correção (`docker/nginx/nginx.conf`):** Configuramos `error_page 429` e `error_page 502 503 504` em *named locations* devolvendo JSON padronizado com `Content-Type: application/json` e cabeçalho `Retry-After: 1`.

### Achado 2 — Gargalo de 1 Evento por Poll na Outbox em *Hot Wallets* (`7,2×` de Ganho)
- **Sintoma antes da otimização:** A query inicial de *claim* da Outbox usava `SELECT DISTINCT ON (aggregate_id)` para garantir que apenas 1 evento de cada carteira saísse por vez. Embora segura para ordem, em uma *hot wallet* com `400` transações (~`750` eventos na mesma carteira), cada ciclo de poll extraía **apenas 1 evento** e fazia 1 `UPDATE` individual:
  - **Antes:** Dreno da Fase 3 levou **`30,61 s`** (`6,53 cmd/s`), deixando **`2.518` mensagens acumuladas na Outbox** (`maxLagSeconds = 37,16 s`).
- **Correção (`PgOutboxRepository.claimDueBatch` + `OutboxPublisherWorker`):** Substituímos por *lane-aware batching*: o SQL seleciona até `OUTBOX_BATCH_SIZE` (`50`) eventos ordenados por `seq` pulando carteiras já arrendadas por outra instância; o worker agrupa por `walletId` (publicando carteiras distintas em paralelo e eventos da mesma carteira estritamente em sequência) e confirma todo o lote num único `UPDATE ... WHERE id IN (...)`:
  - **Depois:** Dreno completo caiu para **`4,24 s` (`47,14 cmd/s` — `7,2×` mais rápido)**, terminando com **`pendingOutbox = 0`** e `maxLagSeconds = 0`.

### Achado 3 — Drenagem `SIGTERM` com Conexões HTTP Keep-Alive Abertas
- **Sintoma nos testes multi-processo e `docker compose stop`:** Sob tráfego intenso com `keepalive`, o `http.Server.close()` aguarda indefinidamente soquetes ociosos na piscina do cliente/Nginx antes de encerrar o processo.
- **Correção (`src/main.ts` + `BeforeApplicationShutdown` nos workers):** Ao receber `SIGTERM`/`SIGINT`, o servidor invoca `httpServer.closeIdleConnections()` (liberando imediatamente conexões ociosas sem cortar requisições em andamento) e os 3 workers drenam em `BeforeApplicationShutdown` **antes** do fechamento do pool PostgreSQL e do cliente SQS em `OnApplicationShutdown`.

---

## 5. Análise Honesta dos Limites Físicos

1. **Por que a vazão HTTP da Fase 1 variou de `382 req/s` (Outbox lenta) para `243 req/s` (Outbox otimizada em tempo real)?**
   - Porque no ambiente local **todos os processos disputam os mesmos núcleos do notebook (`i5-1335U`)** e, principalmente, o **MiniStack** roda em Python single-process. Com a Outbox otimizada drenando milhares de `SendMessage` FIFO em tempo real durante a própria Fase 1, o emulador SQS e o I/O de WAL do PostgreSQL dividem CPU com as requisições HTTP — trocando pico bruto de entrada por **zero acúmulo de *backlog* (`outbox_lag` controlado)**. Em AWS real (SQS gerenciado + RDS separado das tarefas ECS), esse acoplamento de CPU local desaparece.
2. **Física da *Hot Wallet* (`~101,65 req/s`, `p50 = 345 ms` com `32` VUs):**
   - Pela Lei de Little ($L = \lambda \cdot W$), com `32` clientes concorrentes enfileirados em **uma única linha (`SELECT ... FOR UPDATE`)** cujo tempo médio de retenção do lock + *fsync* de `COMMIT` no PostgreSQL é de `~9,8 ms` ($\lambda_{max} \approx 1 / 0,0098 \approx 102\text{ TPS}$), a latência mediana esperada na fila é $W \approx 32 / 101,65 \approx 315\text{ ms}$ — praticamente cravado nos **`304–345 ms` medidos experimentalmente**, com **`0` timeouts de lock (`55P03`)** e **`0` erros `500`**.
