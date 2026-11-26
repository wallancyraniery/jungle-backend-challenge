# Gate de revisão P3/P4 — aplicação e resiliência

## Revisão da base

O ponto de partida foi o README da especificação oficial fixado na [matriz](rastreabilidade.md). Antes de alterar o fluxo, o ensaio de P2 foi reproduzido em cópia da base: oito testes PostgreSQL, zero falhas e 79 asserções. A revisão verificou também as queries e o alcance de cada prova.

| Área revisada | Conclusão e ação |
|---|---|
| Unidade financeira e contextos | Cada comando cria um EntityManager por fork. O lock da carteira precede a decisão; resultado, saldo, ledger, inbox aplicável e outbox participam do mesmo commit. A suíte P2 induz falha de escrita e confere as cinco tabelas. P4 limita as esperas SQL e mantém a rede do broker fora dessa transação. |
| Dinheiro e identidades | O ORM recebe strings do domínio numeric e reidrata Money sem conversão para ponto flutuante. A versão e a contagem de lançamentos são contadores. Unicidade de jogador/moeda, provedor/ID externo, chave financeira e transação/carteira são verificáveis diretamente no schema. O hash canônico exclui transporte. |
| Histórico e replay | A aplicação usa o resultado persistido. O trigger anterior impedia UPDATE terminal, mas um DELETE de LOSS sem ledger poderia apagar a identidade. A migration 002 bloqueia DELETE e TRUNCATE do histórico, e há regressão SQL para LOSS seguida de replay. A inbox agora distingue MESSAGE_ID_CONFLICT do conflito da chave financeira. |
| Concorrência | Carteiras diferentes progridem sob locks independentes. A nova seleção de referência mantém a carteira como primeiro lock e relê o agendamento devido. Outbox usa lease com token e SKIP LOCKED. O teste P2 disputa o saldo entre três processos; os testes P4 observam espera real por lock, ACK, expiração e retomada. Deadlocks, timeout de lock e erro de serialização permitem repetir a unidade inteira. Não foi induzido um ciclo de deadlock entre dois escritores neste gate. |
| Tipos | TypeScript 5.9.3 verifica fontes, testes e CLI com strict, exactOptionalPropertyTypes e noUncheckedIndexedAccess. skipLibCheck pula a verificação interna das declarações de terceiros. As assinaturas dessas bibliotecas ainda são usadas para checar os chamadores. A auditoria adicional com tsc --noEmit --skipLibCheck false reproduziu exatamente dois diagnósticos TS2344 em EntitySerializer.d.ts do MikroORM, ambos envolvendo forceObject e propriedades opcionais exatas. Nenhum diagnóstico teve origem nos fontes do projeto. |
| Reversão cruzada | Foi preservada a unicidade por tipo. REFUND e ROLLBACK da mesma BET podem gerar dois créditos. ROLLBACK do REFUND debita. Os testes também cobrem referência incompatível e saldo insuficiente na reversão. O ledger pode reconciliar perfeitamente nos dois caminhos; a legitimidade econômica exige decisão do dono do domínio antes de produção. A alternativa econômica está nas [regras financeiras](regras-financeiras.md). |

## Execução e diagnóstico

O [README](../README.md) contém os nove endpoints, os comandos reproduzíveis e um exemplo de abertura, aposta, replay, consulta e reconciliação. O diagrama e os tempos de retry encontram-se na [arquitetura](../ARCHITECTURE.md). Para acompanhar uma transação, siga o correlationId na entrada, use transactionId para localizar o resultado e o lançamento e use eventId para confirmar a entrega da outbox. O saldo da carteira pode mudar depois da decisão; o saldo devolvido em replay permanece associado à transação terminal.

HTTP e SQS passam pela mesma aplicação. A entrada HTTP pode usar um guard de identidade externa e está vinculada a loopback. A entrada de comandos valida o envelope, registra inbox e confirma a mensagem depois do commit. A fila de eventos transporta apenas envelopes de integração. Interromper o serviço entre commit e publicação deixa uma linha pendente; interrompê-lo entre envio e confirmação deixa um lease que vence e permite o reenvio do mesmo evento. A deduplicação de efeitos financeiros acontece no PostgreSQL.

PostgreSQL 17.10 e MiniStack 1.5.44 estão fixados por digest no Compose. A escolha do MiniStack foi avaliada com o SDK SQS 3.1177.0 e chamadas reais a filas FIFO em container. O projeto anuncia suporte às operações usadas; a decisão de compatibilidade está sustentada pelos testes de grupo FIFO, deduplicação, alteração de visibilidade, redelivery e redrive nativo. O ambiente não usa conta AWS, acesso ao socket Docker pelo emulador nem portas públicas. LocalStack continua uma alternativa permitida; nenhum benchmark comparativo entre produtos foi feito. [Projeto oficial do MiniStack](https://github.com/ministackorg/ministack)

## Evidências e como interpretá-las

| Ensaio | Observação |
|---|---|
| Canais e contratos | Submissões nas duas direções HTTP ↔ SQS preservam o ID e o saldo original. Uma inserção entre páginas do extrato não desloca a próxima página. As consultas internas e por provedor recuperam o mesmo resultado. |
| Reconciliação | A suíte produz deliberadamente uma divergência no banco descartável, verifica o sinal da diferença e a métrica e confirma por nova leitura que a aplicação preservou o saldo divergente. Só a fixture restaura os dados. |
| Redelivery e DLQ | Mesmo ID de mensagem e outro conteúdo financeiro, além de JSON inválido, foram encaminhados à DLQ. Carteira inexistente produziu retry e esgotamento. Separadamente, recebimentos sucessivos comprovaram a política nativa de redrive e o bloqueio de mensagens seguintes do mesmo grupo enquanto a primeira estava invisível. |
| Morte após commit | Processo filho retornou de uma submissão real e comunicou a barreira antes do ACK. O pai enviou SIGKILL, confirmou a transação por HTTP, observou a outbox pendente, recebeu novamente o comando e conferiu um débito, saldo e ledger. |
| Morte após envio | Outro processo confirmou SendMessage e comunicou a barreira antes do UPDATE de publicação. O banco ainda mostrava lease e evento pendente. Publishers concorrentes drenaram o restante e o lease vencido foi retomado. O conjunto de IDs observados no destino foi confrontado com o conjunto gravado na outbox. |
| Duplicação de evento | O FIFO pode suprimir um segundo envio próximo. Para exercitar a defesa do consumidor independentemente dessa janela, o teste reapresenta o mesmo envelope com outro ID de deduplicação de transporte e verifica, por chave única no PostgreSQL de ensaio, que o eventId já aplicado não gera um segundo efeito. Essa projeção é uma fixture, não um consumidor de produção. |
| Falha do broker | Docker pausou apenas o container SQS identificado pelo projeto aleatório do teste. Liveness continuou 200, readiness retornou 503 e a tentativa de envio deixou backoff persistido. Após unpause, eventos foram confirmados e a carteira reconciliada. |
| Pendências | Processo real interrompido após uma tentativa deixou o contador e a data no banco. Duas retomadas concorrentes após a BET produziram uma resolução. O esgotamento gerou REFERENCE_NOT_FOUND e evento de rejeição. Nesse ensaio a data devida foi adiantada para exercitar oito tentativas sem esperar três minutos. |
| Encerramento | O teste manteve lock de carteira, observou o worker aguardando em pg_stat_activity, enviou SIGTERM e liberou o lock. O processo terminou com código zero após o commit e o ACK. |

## Resultado final em cópia limpa

O runtime local foi Bun 1.3.14. Com cache inicialmente vazio, `bun install --frozen-lockfile` instalou 228 pacotes em 2,84 s. O gate `bun run check` passou em typecheck, lint de 37 arquivos, build da biblioteca e do executável e unidade. O executável gerado em dist também criou as filas, abriu a API, recebeu comandos e publicou eventos no teste de sistema. Um ensaio preliminar revelou falha de inicialização durante o provisionamento. O Compose passou a verificar o endpoint HTTP de saúde do emulador, e a inicialização das filas tem quatro tentativas idempotentes com espera limitada.

| Comando | Testes aprovados | Asserções | Tempo da suíte nesta execução |
|---|---:|---:|---:|
| bun run test:unit, executado por check | 54 | 7.840 | 0,50 s |
| bun run test:postgres | 8 | 81 | 9,82 s |
| bun run test:system | 10 | 124 | 58,51 s |
| Total | **72** | **8.045** | Zero falhas |

O ensaio de migration criou primeiro a versão de P2, inseriu uma referência pendente, aplicou a versão 002 e conferiu a recuperação do agendamento. A reversão para P2 conservou a transação pendente. A suíte também reverteu o schema até zero e reaplicou as duas versões. O teste do guard substituiu a política local por uma que exige identidade e verificou 401 nas rotas financeiras e 200 em health.

O host expunha quatro CPUs lógicas e 3,7 GiB de RAM. Na amostra final de docker stats do teste de sistema, PostgreSQL usou **67,73 MiB de 320 MiB** e MiniStack usou **52 MiB de 384 MiB**. A leitura de CPU foi 8,73% e 0,00%, respectivamente. Os containers e redes dos dois gates foram encerrados. Os números são amostras após os cenários, não picos nem benchmark.

O repositório segue na branch main, sem commits, remoto ou conteúdo no índice. Há 58 arquivos candidatos neste snapshot, entre fontes, migrations, testes, scripts, manifestos e documentação. O verificador inspeciona também os arquivos novos: whitespace, assinaturas comuns de segredo, caminhos pessoais e exclusão de artefatos locais. O pacote é local e contém os arquivos inventariados, sem bancos, dependências instaladas ou configuração privada.

## Limites e revisão humana

A recuperação é de entrega pelo menos uma vez. Cada sistema que consumir eventos precisa tornar durável sua própria deduplicação. O teste com processos interrompe aplicação e publisher; a pausa de MiniStack demonstra indisponibilidade temporária preservando o container. Destruir o banco de ensaio em tmpfs ou o armazenamento do emulador não equivale a uma implantação durável. Não foram medidos throughput sustentado, percentis de latência ou pico de memória. As métricas atuais são locais ao processo; o mapa em memória não decide idempotência.

Para P5, a prioridade proposta é ampliar os ensaios de falhas combinadas e duração sob contenção, inclusive redelivery após indisponibilidade prolongada e consumo concorrente no destino real de eventos. Para P6, consolidar as evidências, escolher a política econômica com o responsável, revisar privilégios e autenticação e preparar a apresentação. Carga é diferencial posterior às garantias obrigatórias. Essas prioridades são propostas para revisão, não requisitos internos atribuídos à empresa.

O Codex inspecionou a base, implementou o recorte, escreveu e executou os testes e preparou a documentação. A avaliação independente por um engenheiro e a aprovação das regras econômicas continuam sob responsabilidade humana. O inventário e o pacote sanitizado são produzidos por `python3 scripts/review.py --export`.
