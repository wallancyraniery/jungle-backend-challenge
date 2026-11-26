# Processador distribuído de apostas

A API NestJS e o consumidor SQS usam `FinanceApplication.submit`. O PostgreSQL confirma saldo, lançamento, resultado, inbox e eventos pendentes na mesma transação. Workers separados retomam referências e publicam eventos já confirmados. O ambiente de avaliação usa exclusivamente loopback e dados sintéticos.

O desafio trata entregas repetidas e fora de ordem, concorrência entre réplicas e interrupções nas fronteiras de commit, publicação e ACK. Valores monetários usam `bigint` no domínio e `numeric` no PostgreSQL. O lock por carteira, a unicidade persistente e o ledger imutável protegem saldo e replay.

```mermaid
flowchart LR
  H["API HTTP · NestJS"] --> A["FinanceApplication.submit"]
  Q["SQS FIFO · MiniStack"] --> C["Consumidor"]
  C --> A
  A --> T["MikroORM · transação PostgreSQL"]
  T --> D["Carteira, resultado, ledger, inbox e outbox"]
  C --> K["ACK após commit"]
  D --> P["Publisher · lease no PostgreSQL"]
  P --> E["Fila de eventos FIFO"]
  D --> R["Worker de referências pendentes"]
  R --> T
```

O gate validou Bun 1.3.14, TypeScript estrito, NestJS 11.2.11, MikroORM 6.6.19, PostgreSQL 17.10, MiniStack 1.5.44 e SDK SQS 3.1177.0. O Compose fixa os dois digests testados.

## Reproduzir os gates

Requisitos: Bun 1.3.14, Docker com Compose, Bash, OpenSSL e Git. Python 3 executa a revisão de arquivos. Para instalar a versão fixada de Bun sem instalação global:

```sh
npm install --prefix .tools/runtime --no-save --no-audit --no-fund bun@1.3.14
export PATH="$PWD/.tools/runtime/node_modules/.bin:$PATH"
```

Na raiz do repositório:

```sh
bun install --frozen-lockfile
bun run check
bun run test:postgres
bun run test:system
bun run test:distributed
bun run test:load
python3 scripts/review.py --export
```

O primeiro gate verifica tipos, lint, build e unidade. O segundo testa migrations, constraints e concorrência financeira. O terceiro sobe PostgreSQL e MiniStack, verifica os contratos via HTTP e SQS e interrompe processos em fronteiras observáveis. O gate distribuído inicia três processos do bundle completo, interrompe os três e valida o estado a partir da nova frota. A carga compara uma e três instâncias. Execute as suítes em série. Cada suíte com infraestrutura cria e remove seu próprio projeto Compose. A exportação usa o inventário do Git, reabre `.tools/release-candidate-p7.tgz`, confere os membros e imprime o SHA-256. Para revisar um pacote extraído, os comandos Bun funcionam diretamente na raiz extraída. Caso deseje executar também o inventário nessa cópia, inicialize ali um repositório vazio com `git init`.

## Executar localmente

A mesma sessão Bash guarda a senha efêmera e as portas atribuídas pelo Docker. A primeira execução pode baixar as imagens fixadas por digest.

```sh
project="jungle-manual-$(openssl rand -hex 8)"
export PGPASSWORD="$(openssl rand -hex 24)"
docker compose -p "$project" up -d --wait postgres sqs
pg="$(docker compose -p "$project" port postgres 5432)"
broker="$(docker compose -p "$project" port sqs 4566)"
export PGPORT="${pg##*:}" SQSPORT="${broker##*:}"
bun run migrate up
bun run queues
bun run start
```

O processo escuta em `127.0.0.1:3000`. A variável PORT altera a porta. O modo padrão inicia HTTP e os três workers. Para isolar funções, execute `bun src/main.ts http`, `consumer`, `publisher` ou `references` como último argumento, com o mesmo ambiente. Ctrl+C ou SIGTERM encerra o processo. É possível reiniciá-lo mantendo o Compose ativo. O banco usa tmpfs para o ensaio: encerrar o container descarta seus dados. Para encerrar o ambiente manual, use `docker compose -p "$project" down --volumes` na sessão de origem.

### Acompanhar uma operação

Em outro terminal, com curl e jq:

```sh
api=http://127.0.0.1:3000
curl -fsS "$api/health/ready"
wallet=$(curl -fsS "$api/wallets" -H 'Content-Type: application/json' \
  -d '{"playerId":"demo","initialBalance":{"amount":"100.00","currency":"BRL"}}' | jq -er .id)
payload=$(jq -nc --arg wallet "$wallet" '{walletId:$wallet,playerId:"demo",providerId:"provider-demo",externalTransactionId:"bet-1",gameId:"game",roundId:"round",kind:"BET",money:{amount:"25.00",currency:"BRL"}}')
curl -fsS "$api/wagering/transactions" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: provider-demo:bet-1' -H 'X-Correlation-Id: demo-1' -d "$payload"
curl -fsS "$api/providers/provider-demo/wagering/transactions/bet-1"
curl -fsS "$api/wallets/$wallet/ledger?limit=1"
curl -fsS -X POST "$api/wallets/$wallet/reconciliation"
```

A aposta retorna saldo `75.00 BRL`. Repetir a mesma submissão devolve o mesmo transactionId e saldo, com idempotentReplay verdadeiro. O extrato retorna o lançamento mais recente e um nextCursor que pode ser enviado como cursor. Procure `demo-1` nos logs para associar o processamento ao atraso de publicação.

| Método e rota | Contrato |
|---|---|
| POST /wallets | 201 com id, jogador, saldo e versão. Carteira duplicada resulta em 409. |
| GET /wallets/:walletId | Saldo materializado e versão atual. |
| GET /wallets/:walletId/ledger | Ordem decrescente de versão. Limit de 1 a 100, padrão 50. Cursor opaco vinculado à carteira. |
| POST /wagering/transactions | Chave obrigatória no header. 200 aplicado/replay aplicado, 202 referência pendente, 422 rejeição com failureCode. |
| GET /wagering/transactions/:transactionId | Fotografia persistida da operação. |
| GET /providers/:providerId/wagering/transactions/:externalTransactionId | Mesma fotografia pela identidade externa. |
| POST /wallets/:walletId/reconciliation | Saldo registrado, saldo reconstruído, diferença, consistência e quantidade de lançamentos na mesma visão SQL. |
| GET /health/live e GET /health/ready | Liveness verifica processo; readiness consulta PostgreSQL e os atributos das três filas. |

Erros de contrato retornam 400, recurso ausente retorna 404, conflito de identidade retorna 409 e indisponibilidade transitória retorna 503. O adaptador não devolve detalhes internos de SQL nem mensagens do SDK. O header X-Correlation-Id é opcional e volta na resposta.

### Repetir a operação pela fila

Na sessão que contém SQSPORT, use o ID da carteira criada para o jogador demo. O exemplo envia o mesmo conteúdo de negócio e a mesma chave da aposta HTTP. Cada envio recebe um messageId próprio. Após o log command_ack com a correlação demo-1, o saldo deve continuar em 75.00 e o extrato deve conter a abertura e um débito.

```sh
bun scripts/send-example.ts "$wallet"
curl -fsS "$api/metrics" | grep -E '^jungle_(idempotent_replay|processing_seconds_count|outbox_pending|dlq_visible)'
curl -fsS -X POST "$api/wallets/$wallet/reconciliation"
```

Se o serviço estiver em primeiro plano, use Ctrl+C e retome-o em segundo plano na sessão que configurou o Compose. Copie para essa sessão o ID de carteira retornado pelo curl e defina `api=http://127.0.0.1:3000`. Para executar os três serviços simultaneamente, use portas livres e o mesmo banco e broker já provisionados.

```bash
bun run build
pids=()
for port in 3000 3001 3002; do
  PORT="$port" bun dist/main.js all &
  pids+=("$!")
done
# Consulte /health/ready em cada porta antes de submeter.
# Ao terminar a demonstração:
kill -TERM "${pids[@]}"
for pid in "${pids[@]}"; do wait "$pid"; done
docker compose -p "$project" down --volumes
```

## Resultados e limites

A carga local de P5/P6 concluiu 288 operações sintéticas, com zero erros técnicos e todas as carteiras conciliadas. No cenário SQS, a vazão foi 2,50 operações/s com uma instância e 4,71 com três. Os resultados correspondem a lotes curtos com concorrência 6. [Metodologia e tabela de resultados](docs/desempenho.md)

- A recuperação validada substitui os processos da aplicação mantendo os containers ativos. O PostgreSQL do Compose usa tmpfs e perde os dados ao parar ou reiniciar o container.
- MiniStack é o ambiente de mensageria testado. A entrega de eventos admite redelivery e exige deduplicação no destino. A homologação AWS e a integração com IdP permanecem pendentes.
- `FAILED` existe no domínio e no schema. A aplicação atual encaminha à DLQ os comandos SQS irrecuperáveis, mas carece de uma transição operacional auditável para `FAILED`. [Política de falhas](ARCHITECTURE.md#estados-financeiros-e-falhas-de-transporte)
- A reversão cruzada segue a leitura por tipo e requer decisão econômica do responsável pelo domínio antes de produção. [Regras financeiras](docs/regras-financeiras.md)

## Material de revisão

- [Release Candidate P7](docs/relatorio-p7.md), [matriz de requisitos](docs/rastreabilidade.md) e [autoria assistida](AGENTS.md).

- [Guia de apresentação e diagnóstico](docs/guia-de-revisao.md), [gate P5/P6](docs/relatorio-p5-p6.md) e [resultados de carga](docs/desempenho.md).

- [Relatório P3/P4](docs/relatorio-p3-p4.md) e [arquitetura](ARCHITECTURE.md).
- [Regras financeiras e ambiguidades](docs/regras-financeiras.md), [unidade transacional](src/persistence/financial-store.ts) e [contratos das entradas](src/application/contracts.ts).
- [Workers de comandos e eventos](src/messaging/workers.ts), [cenários de resiliência](tests/system/flows.test.ts) e [processo de barreira usado nos testes](tests/system/boundary-worker.ts).
- [Relatório anterior](docs/relatorio-p1-p2.md) e [orientação ao desenvolvimento assistido](AGENTS.md).
