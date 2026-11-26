# Matriz de requisitos e evidências

Revisão oficial `c7143e6d041585d6913f56eb7415105e074f83dc`, SHA-256 do README `47795fce2fc38cae5f1b91368ebaf80b7a2ed1fe147f36704b665faf0613812e`. A matriz de avaliação atribui 20 pontos a correção financeira, 20 a concorrência, 15 a idempotência, 15 a mensageria/falhas, 10 a modelagem, 10 a testes, 5 a observabilidade e 5 a documentação. [Fonte oficial](https://github.com/junglegaming/backend-challenge/blob/c7143e6d041585d6913f56eb7415105e074f83dc/README.md)

| Seção | Critério | Evidência neste gate e pendências |
|---|---|---|
| 4–6.1 | Bun 1.x, TS estrito, factories, dinheiro exato | Lockfile, build, lint, [Money](../tests/unit/money.test.ts), faixa máxima e ida/volta em PostgreSQL. |
| 6.2, 6.4, 9 | Wallet única, versão só muda com o saldo, OPENING, extrato balanceado e imutável | [Wallet](../tests/unit/wallet.test.ts), [ledger](../tests/unit/wallet-ledger-entry.test.ts), migration e ensaios SQL diretos de integridade. |
| 6.3, 7 | Tipos, estados terminais, escopo e integridade das reversões, recusas diagnosticáveis | [Operações](../tests/unit/wager-transaction.test.ts), decisão documentada sobre REFUND + ROLLBACK, unicidade parcial no PostgreSQL. |
| 7.1 | Operação fora de ordem permanece rastreável e pode ser retomada ou expirar | Migration 002 recupera pendências preexistentes. A suíte de sistema verifica agendamento persistido, reinício entre tentativas, seleção concorrente, resolução e expiração com evento de rejeição. |
| 5, 8, 13 | Duas apostas de 80 disputam 100 em ≥3 processos; carteiras distintas progridem | [Integração](../tests/postgres/finance.test.ts) com barreira entre processos, lock_timeout numa sessão independente e reconciliação SQL. |
| 3, 9, 10 | 50 submissões concorrentes, replay histórico e hash divergente | Unicidade por chave e identidade externa, inbox persistente, 50 entregas, reabertura do ORM e replay. HTTP e SQS convergem na mesma aplicação. SIGKILL entre commit e ACK força redelivery real e preserva um único débito. |
| 6.5, 10, 11 | Atomicidade, eventos versionados e entrega após commit | [Mensagens e eventos](../tests/unit/messages.test.ts), rollback induzido em escrita da outbox. MiniStack em container cobre FIFO, redrive, lease, publicação concorrente, morte antes da confirmação, indisponibilidade e drenagem em SIGTERM. |
| 9, 12 | Reconciliação, consultas com cursor, health, logs, métricas e diagnóstico | Saldo reconstruído por SQL em cada cenário de integração. Os nove endpoints são exercitados via HTTP. Uma divergência induzida é registrada e devolvida, com o saldo preservado. Logs JSON têm IDs e medições de status, retry, latência e publicação. |
| 2, 13, 14 | Extensão de autenticação, documentação e experiência de revisão | Roteiro local, relatórios, exportação e ponto de revisão. HttpIdentityPort é substituível para as rotas financeiras. Health permanece público. IdP externo continua diferido. |

A [suíte PostgreSQL](../tests/postgres/finance.test.ts) exercita as restrições do banco e as migrations. A [suíte de sistema](../tests/system/flows.test.ts) cobre as fronteiras HTTP e SQS. A [suíte distribuída](../tests/distributed/fleet.test.ts) substitui a frota completa mantendo a infraestrutura ativa. As barreiras aguardam commit ou envio real antes de sinalizar ao processo pai. Nos ensaios de expiração induzida, apenas datas de trabalho do banco descartável são antecipadas.

## Evidências distribuídas da seção 13

As referências abaixo usam [suíte distribuída](../tests/distributed/fleet.test.ts), [suíte de sistema](../tests/system/flows.test.ts) e [barreira de processo](../tests/system/boundary-worker.ts). PG significa PostgreSQL. SQS significa MiniStack. Ambos rodam em containers reais e descartáveis.

| Nº e requisito | Arquivo | Infraestrutura | Participantes | Condição | Esperado | Observado | Invariante | Limitação |
|---|---|---|---|---|---|---|---|---|
| 1. 50 apostas iguais | fleet.test.ts | PG + SQS | 3 serviços completos | 50 POSTs paralelos distribuídos | 1 débito e 49 replays | 1 ID, 49 replays e saldo 75.00 | Identidade única, um lançamento e reconciliação | Janela curta |
| 2. Disputar saldo | fleet.test.ts | PG + SQS | 2 dos 3 serviços | 2 apostas de 80.00 sobre 100.00 | Uma aceita, uma rejeitada | HTTP 200 e 422, saldo 20.00 | Sem saldo negativo ou débito perdido | Mesmo banco primário |
| 3. Isolar carteiras | fleet.test.ts | PG + SQS | Sessão detentora do lock e dois serviços | Bloquear A enquanto B recebe aposta | B conclui e A expira | B retornou 200, A 503 e lock_conflict incrementou em 1 | B reconciliou em 19.00 | A contenção foi induzida |
| 4. Três processos | fleet.test.ts | PG + SQS | 3 PIDs, cada um com HTTP e três workers | Requests distribuídos pela origem HTTP | Serviços independentes no mesmo estado | Três readiness positivas, replays e reversões consistentes | Unicidade financeira compartilhada | Host único |
| 5. Morte antes do ACK | flows.test.ts + boundary-worker.ts | PG + SQS | Filho consumidor e consumidor substituto | SIGKILL após resposta do commit e antes do ACK | Redelivery sem segundo débito | Replay incrementou em 1, linha de ledger única, saldo 75.00 | Commit e inbox precedem ACK | Barreira restrita ao processo de teste |
| 6. Publishers concorrentes | flows.test.ts + boundary-worker.ts | PG + SQS | Dois filhos e dois publishers de retomada | Envio, morte antes de confirmar e expiração | IDs distintos na reserva e retomada sem perda | Evidência de leases, uma seleção por reserva ativa, todas as IDs verificadas na fila e uma tentativa adicional por lease abandonado | Outbox publicada somente após commit, evento lógico preservado | Deduplicação no destino demonstrada em fixture |
| 7. Referência fora de ordem | fleet.test.ts + flows.test.ts | PG + SQS | Consumidores e resolvers independentes | REFUND chega pela fila antes da BET HTTP | Pendência durável, resolução após referência | 100.00 antes e após a sequência, agendamento removido. Expiração sem referência gera REFERENCE_NOT_FOUND na suíte de sistema | Nenhum crédito antecipado e ledger conciliado | Para o esgotamento, o teste antecipa vencimentos |
| 8. Reinicialização | fleet.test.ts | PG + SQS | Frota de 3 substituída por outros 3 PIDs | Parar todos com REFUND pendente e reiniciar | Pendência recuperada e replay histórico | REFUND resolvido, inbox preservada, outbox drenada e todas as carteiras conciliadas | Persistência independente dos processos | PG e SQS permanecem ativos |

Os cenários adversariais adicionais cobrem chave global disputada entre carteiras, dois REFUND e um ROLLBACK concorrentes, ROLLBACK de REFUND, overflow de crédito por um centavo, reconciliação durante escrita e lease vencido. A suíte PostgreSQL reabre o ORM, executa migrations up/down/up e induz falha dentro da transação de escrita da outbox. Os testes unitários cobrem escala, operações exatas, moeda, regras de BET, WIN, LOSS, REFUND e ROLLBACK e idempotência divergente.

## Avaliação da seção 14

Classificação interna para revisão independente.

| Área | Classificação | Evidência |
|---|---|---|
| Correção financeira | Atendido com evidência | Money exato, contratos decimais, consistência do ledger, concorrência entre reversões e reconciliação. A leitura econômica de reversão cruzada exige decisão humana antes de produção. |
| Concorrência | Atendido com evidência | Cenários 1–4 e 6, três PIDs completos e lock por carteira. |
| Idempotência | Atendido com evidência | Cenários 1, 5 e 8, conflito de chave global, inbox persistente e replay do resultado original. |
| Mensageria e falhas | Atendido com evidência | MiniStack real em container, publicação pós-commit, retry, DLQ, redrive, recuperação e SIGTERM in-flight. |
| Modelagem e arquitetura | Atendido com evidência | Factories privadas, Money sem dependência de ORM, adaptadores de entrada e limites transacionais documentados. |
| Testes | Atendido com evidência | Unidades, integração PostgreSQL, sistema e frota distribuída com asserções financeiras. |
| Observabilidade | Atendido com evidência | Logs, métricas por instância, gauges compartilhados, métricas na pausa do broker, falha do destino de log e health separado. |
| Documentação | Atendido com evidência | Setup em cópia extraída, exemplos, comandos, decisões e limitações. |
| Carga opcional | Atendido com evidência | Oito ensaios de HTTP e SQS com resultados e metodologia registrados. |
| IdP, OpenTelemetry e dashboard | Não aplicável, com justificativa | Opcionais no desafio e diferidos. A porta HTTP de autorização tem teste e o endpoint de métricas permite coleta externa. |
| Execução no GitHub | Parcialmente atendido | Workflow preparado, YAML verificado e comandos testados localmente. Execução no GitHub pendente de publicação autorizada. |

### Falhas eliminatórias

| Condição eliminatória | Classificação da proteção | Evidência |
|---|---|---|
| number para dinheiro | Atendido com evidência | bigint em unidades mínimas, decimal em texto na entrada/saída, PostgreSQL numeric exato e teste no último centavo do limite. |
| Saldo negativo causado por race | Atendido com evidência | Cenário 2 e constraint de saldo não negativo. |
| Débito ou crédito duplicado | Atendido com evidência | Cenários 1 e 5 e disputa entre reversões do mesmo tipo. |
| Idempotência apenas em memória | Atendido com evidência | Índices únicos, hash persistido, inbox e replay após reinício. |
| Correção em só uma instância | Atendido com evidência | Cenários 1–4, 6 e 8. |
| Evento publicado antes do commit | Atendido com evidência | Falha de escrita da outbox reverte todos os efeitos. Publisher lê registros confirmados em transação própria. |
| Ausência de ledger auditável | Atendido com evidência | Triggers contra mutação, origem e movimento verificados no commit, paginação e reconciliação. |
| PostgreSQL e SQS substituídos integralmente por mocks | Atendido com evidência | Suítes reais nos containers fixados no Compose. |

## Aceitação do Release Candidate P7

| Seções | Classificação | Evidência e limite |
|---|---|---|
| 1, 3–5 | Atendido com evidência | Stack e contratos fixados. [Revisão P7](relatorio-p7.md) e suites de concorrência e atomicidade desta matriz. |
| 6.0–6.2 e 6.4–6.5 | Atendido com evidência | Factories, Money, carteira, ledger e envelopes. Suites unitárias e PostgreSQL. |
| 6.3 | Parcialmente atendido | Estados terminais e `fail()` cobertos em unidade. A operação ainda carece de persistência de FAILED para uma falha permanente identificável. O consumidor usa DLQ para entregas esgotadas e preserva decisões confirmadas. |
| 7–11 | Atendido com evidência | Regras, referências, três serviços, HTTP, inbox, outbox e recuperação testados. Reversão cruzada por tipo depende de validação econômica e retomada pressupõe infraestrutura preservada. |
| 12–13 | Atendido com evidência | Os gates cobrem observabilidade, integração e concorrência. P7 testa diagnóstico sanitizado de ACK incerto preservando PROCESSED, um débito e replay. |
| 2, 14 e diferenciais | IdP opcional diferido. Avaliação, falhas eliminatórias e carga conforme as tabelas anteriores. | GitHub Actions preparado e verificado localmente. Execução remota após autorização. |
