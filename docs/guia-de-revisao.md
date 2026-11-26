# Guia técnico para apresentação e diagnóstico

Comece pela aposta de 25.00 BRL do README. Anote o ID retornado, compare o saldo de 75.00 com o lançamento de débito e envie o exemplo SQS. A correlação conecta as tentativas nos logs. Consulte a transação e a reconciliação depois do ACK. O replay deve devolver o ID e o saldo da decisão original. Um movimento posterior pode mudar o saldo consultado na carteira.

## Percorrer o commit

1. Em [contracts.ts](../src/application/contracts.ts), compare a origem da chave nos dois canais. O parser admite apenas campos conhecidos. A conversão para Money valida escala e moeda antes de operar sobre unidades mínimas inteiras.
2. Em [finance.ts](../src/application/finance.ts), acompanhe a submissão comum. Em [financial-store.ts](../src/persistence/financial-store.ts), siga a aquisição de lock na carteira, a consulta das duas identidades e o registro de inbox quando aplicável. A mesma identidade com carga divergente deve falhar antes de produzir efeito. A aplicação devolve ao replay a fotografia persistida.
3. Em [wager-transaction.ts](../src/domain/wager-transaction.ts), siga settle. Saldo insuficiente encerra a aposta como rejeitada. Um débito aceito produz carteira e lançamento com saldos anterior e posterior. A presença de uma referência pode adiar a decisão e gravar trabalho para outro processo.
4. Ainda no mesmo commit, o store persiste transação, saldo, versão, lançamento e envelopes. Consulte os checks, índices únicos e triggers diferidos na [migration inicial](../src/persistence/migrations/001-up.sql). A falha induzida durante a escrita da outbox deve desfazer inclusive a inbox. Uma recusa de negócio confirmada, por outro lado, deixa resultado e evento de rejeição.
5. Em [workers.ts](../src/messaging/workers.ts), siga os dois caminhos independentes após o commit. O consumidor confirma o receipt handle. O publisher reserva um evento com SKIP LOCKED e envia fora da transação SQL. O update final exige token e prazo válidos. Se ocorrer queda entre envio e confirmação, um novo envio pode ocorrer com o mesmo eventId. O consumidor do evento precisa persistir sua própria deduplicação.
6. Reconcilie com um único SELECT, que vê saldo materializado e somatório sob o mesmo snapshot. Na paginação, o cursor contém carteira e última versão. Em caso de divergência, examine o extrato e os IDs relacionados. A reconciliação é somente leitura.

Um lock global bloquearia carteiras independentes. O lock por carteira limita a fila à região do saldo compartilhado. Um cache de chaves por réplica perderia a proteção no reinício. Uma publicação síncrona entre o débito e o commit exporia eventos que o banco ainda pode reverter. A outbox troca essa janela por atraso mensurável de publicação e possibilidade de redelivery.

## Ler GET /metrics

O endpoint retorna texto Prometheus 0.0.4. Os nomes abaixo têm prefixo `jungle_`. Contadores e histogramas começam de novo ao reiniciar o processo. O único label de negócio é status com cinco valores predefinidos. Identificadores de carteira, transação, provedor, mensagem e correlação ficam nos logs JSON, quando disponíveis. O tempo dos logs é UTC. Nenhum payload completo ou saldo é necessário para agregar as séries.

| Série por instância | Semântica e unidade |
|---|---|
| transactions_total{status} | Transições confirmadas de comandos externos para o status. Aceite pendente e resolução final contam separadamente. Replay, retentativa ainda pendente e OPENING ficam fora. |
| idempotent_replay_total | Submissões compatíveis que encontraram uma operação existente, inclusive redelivery. |
| command_ack_total, command_retry_total, dlq_sent_total | ACKs no fluxo normal, reagendamentos de visibilidade e envios explícitos à DLQ. Uma entrega posterior pode reenviar a mesma mensagem. Redrive nativo ocorre no broker. |
| reference_retry_total, outbox_retry_total | Tentativas confirmadas de resolver referências e reagendamentos de publicação confirmados após erro de envio. |
| outbox_lease_lost_total | Tentativas que já não tinham direito de confirmar ou reagendar o evento. |
| lock_conflict_total | Submissões abortadas com SQLSTATE 55P03, 40P01 ou 40001. Contenção resolvida aguardando a linha não incrementa o contador. |
| processing_seconds | Histograma do tempo de FinanceApplication.submit, incluindo espera pelo banco, replay e exceções. Transporte HTTP, parse anterior e ACK ficam fora. |
| outbox_publish_seconds | Histograma da idade dos eventos ao confirmar publicação, desde occurredAt. Publicação ainda pendente não entra. |
| reconciliation_divergence_total | Consultas de reconciliação que observaram diferença entre saldo e ledger. |
| consumer_unavailable_total, publisher_unavailable_total, reference_unavailable_total | Iterações que terminaram em exceção no respectivo worker. |
| log_write_error_total | Falhas síncronas no destino de logs. A atualização financeira segue seu fluxo. |

Os histogramas expõem bucket cumulativo em segundos, sum e count. Para agregar réplicas, some o aumento dos contadores por janela ou os buckets de mesmo limite. Os registros são observações do processo após o commit e podem faltar se ele morrer imediatamente após a confirmação. Para auditoria financeira, consulte o PostgreSQL.

| Gauge global observado por cada réplica | Interpretação |
|---|---|
| outbox_pending, outbox_oldest_seconds | Número de eventos sem confirmação e idade do mais antigo, em segundos. Inclui reservas e backoff. Com fila vazia a idade vale zero. |
| dlq_visible | Profundidade visível aproximada informada pelos atributos SQS. Uma mensagem em processamento pode estar invisível. |
| outbox_scrape_up, dlq_scrape_up | 1 quando a respectiva fonte forneceu o valor, 0 quando indisponível. Na falha de coleta o valor global daquela fonte é omitido. |

Raspe uma réplica para esses gauges globais ou use o máximo entre coletas próximas. Somá-los multiplica a mesma fila pelo número de réplicas. Um backlog crescente com readiness degradada sugere verificar banco e broker. Se a readiness estiver saudável e apenas uma carteira apresentar timeouts, procure a transação que mantém seu lock. Liveness responde sobre o processo mesmo durante a pausa do broker. Um pico de duplicatas pede correlação com redelivery, ACK, visibilidade e falhas anteriores.

## Demonstrar as fronteiras de falha

Use `test:postgres` para observar rollback induzido, dados legados e restrições SQL. Use `test:system` para acompanhar SIGKILL entre commit e ACK, SIGKILL entre envio e confirmação, pausa do broker, lease vencido e falha do coletor. Use `test:distributed` para ver os PIDs antes e depois do reinício e a conciliação após escritas concorrentes. A [matriz](rastreabilidade.md) indica a asserção que diferencia cada resultado correto de uma perda ou duplicação.

O MiniStack exercitou filas FIFO locais, bloqueio por grupo, deduplicação de transporte, alteração de visibilidade, redelivery e redrive. Distribuição de latência, consistência dos atributos, quotas, IAM, falhas regionais e persistência do SQS da AWS exigem ambiente próprio. No Compose, parar o container PostgreSQL descarta o tmpfs. O ensaio de reinício preserva a infraestrutura e substitui os processos da aplicação.

## Roteiro de demonstração

1. Siga o [README](../README.md) para provisionar os containers, migrar, criar as filas e aguardar readiness.
2. Abra a carteira sintética com 100.00 BRL e envie a BET de 25.00 via HTTP. Registre o transactionId e a chave.
3. Reenvie a mesma solicitação pelo SQS. Aguarde command_ack e compare ID, extrato, saldo conciliado e o incremento de idempotent_replay_total.
4. Execute `bun run test:distributed` para apresentar os PIDs e as corridas. Execute `bun run test:system` para reproduzir as fronteiras de ACK, envio e lease. O contador command_ack_uncertain_total mede erros de ACK após o retorno do commit.
5. Apresente os resultados de carga já medidos. Deixe a infraestrutura da demonstração intacta ao substituir processos e encerre o projeto Compose depois de observar o replay.

## Perguntas para preparar a apresentação

| Pergunta | Onde estudar |
|---|---|
| Por que número inteiro em centavos representa o contrato e onde ocorre a conversão? | [Money.from, add e toJSON](../src/domain/money.ts) e [mapeamento](../src/persistence/mapping.ts). |
| Como provar que o lançamento corresponde à decisão e ao saldo materializado? | [Wallet.debit e credit](../src/domain/wallet.ts), [reconcile](../src/application/finance.ts) e os triggers `wallet_movement` e `ledger_origin` na [migration](../src/persistence/migrations/001-up.sql). |
| Onde estão o agregado, os adaptadores e o limite da Unit of Work? | Domínio em [src/domain](../src/domain), entradas no [controller](../src/http/server.ts) e no [consumer](../src/messaging/workers.ts). `FinancialStore.transaction` usa EntityManager isolado e transação MikroORM, organizada como Unit of Work. [Persistência](../src/persistence/financial-store.ts) |
| Por que usar lock pessimista por carteira e índices únicos globais? | Veja a ordem lock → consulta de identidade → decisão em `FinancialStore.submit` e a [corrida entre três processos](../tests/distributed/fleet.test.ts). |
| Como o serviço diferencia erro de ACK de uma rejeição ou operação não aceita? | Siga `CommandConsumer.once` e `OutboxPublisher.once` nos [workers](../src/messaging/workers.ts) e a [tabela de estados](../ARCHITECTURE.md#estados-financeiros-e-falhas-de-transporte). |
| O que fica de fora ao extrapolar o ensaio local? | Explique tmpfs, retries, deduplicação no destino, diferenças do emulador e método de coleta no [relatório de desempenho](desempenho.md). |
