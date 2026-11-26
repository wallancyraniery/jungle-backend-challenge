# P5/P6 — Verificação distribuída e preparação para revisão

O recorte entrega um processador local para avaliação técnica, com PostgreSQL e MiniStack em containers, três serviços completos concorrentes, métricas Prometheus por réplica e um comando de carga. A referência é a revisão oficial identificada na [matriz](rastreabilidade.md), que cruza os oito cenários da seção 13, as oito áreas da seção 14 e todas as condições eliminatórias.

## Auditoria e correções

| Fluxo | Problema ou garantia examinada | Correção e evidência |
|---|---|---|
| Limites monetários, reversões e consistência | A aritmética precisa preservar o último centavo e impedir duplicação sob corrida. | Money usa bigint e PostgreSQL usa numeric. A suíte distribuída rejeita crédito de 0.01 acima do máximo e demonstra um REFUND por referência e um ROLLBACK por referência. A reconciliação confirma os efeitos na leitura por tipo, cuja validade econômica permanece sob revisão. |
| Transação, locks e constraints | Em concorrência, carteira, inbox, lançamento e eventos precisam confirmar juntos. | O lock começa na carteira, com timeout, e o banco arbitra identidades globais. A falha de escrita da outbox desfaz inclusive inbox e ledger. Triggers verificam origem e imutabilidade dos lançamentos. A suíte PostgreSQL valida upgrade de dados legados e down/up em banco descartável. |
| Replay, extrato e reconciliação | O resultado original deve sobreviver a operações posteriores. A reconciliação precisa de uma visão coerente sob escrita. | A suíte de sistema confere a página seguinte após uma inserção. A frota confere o replay após mudanças de saldo e reinício e observa reconciliações durante escritas. |
| Inbox preexistente | Uma linha compatível com processed_at nulo continuava sem marca após concluir a operação. | A marca agora participa da mesma transação financeira. A regressão insere uma linha anterior, força replay pelo SQS, verifica a marca e o ACK e espera um único débito. |
| Outbox com lease vencido | O antigo publisher podia confirmar ou reagendar com o token original mesmo após perder o prazo. | Os dois updates exigem token e lease vigente pelo relógio do banco. O ensaio expira o lease depois de enviar, tenta as duas saídas e comprova que outro publisher retoma o evento. |
| Logs em caminhos críticos | Uma exceção síncrona no destino dos logs podia escapar após o commit e afetar a resposta ou o fluxo do consumidor. | O destino é isolado e as falhas têm contador. A regressão observa HTTP 200, ACK, replay, histograma e saldo reconciliado com o destino sempre lançando exceção. |
| Timeouts, retries e encerramento | É preciso distinguir recusa financeira, falha temporária e envelope irrecuperável. | Uma recusa confirmada recebe ACK. Uma indisponibilidade leva a retry com visibilidade. Mensagem inválida ou esgotada vai à DLQ. A suíte pausa o broker, comprova liveness independente e recupera o publisher, além de drenar trabalho em andamento no SIGTERM. |
| Capacidade e exposição de dados | Três processos dividem o banco e o broker. Logs e métricas precisam de limites. | O teto da frota e harness é de 20 conexões em um servidor configurado para 25. Logs selecionam IDs e códigos. Séries usam status fixos e omitem payloads. Métricas globais têm indicadores de coleta e contagens locais continuam disponíveis durante a pausa do broker. |

## Validação reprodutível

| Comando na cópia extraída | Resultado |
|---|---|
| `bun install --frozen-lockfile` | Dependências instaladas pelo lockfile. |
| `bun run check` | Typecheck estrito, Biome, build e 54 testes unitários. |
| `bun run test:postgres` | 8 testes em PostgreSQL. |
| `bun run test:system` | 12 testes e 159 asserções em PostgreSQL e MiniStack, incluindo as janelas de SIGKILL, SIGTERM e expiração. |
| `bun run test:distributed` | Uma jornada com 46 asserções e seis PIDs em duas frotas sucessivas, com três serviços completos por vez. |
| `bun run test:load` | Oito lotes de 36 operações com reconciliação de todas as carteiras e zero erros técnicos. |
| `bash -n scripts/test-postgres.sh` e `bash -n scripts/test-system.sh` | Sintaxe dos scripts validada. |
| `python3 scripts/review.py --export` | Inventário, verificação de conteúdo e comparação dos membros extraídos com os arquivos candidatos. |

Nos ensaios distribuídos, 50 submissões geraram um débito e 49 replays. Duas apostas de 80.00 sobre saldo de 100.00 deixaram 20.00. O replay após reinício ainda devolveu o saldo histórico da primeira aposta, 75.00. As evidências de cada caso incluem processo, condição e limitação na [matriz](rastreabilidade.md).

O endpoint `GET /metrics` publica status, replays, retries, DLQ explícita, conflitos de lock, latência e idade de publicação. As métricas operacionais do backlog incluem o total pendente e o evento pendente mais antigo. A profundidade de DLQ é aproximada. A pausa do MiniStack verifica que a coleta do PostgreSQL ainda funciona quando os atributos da fila ficam indisponíveis. A [apresentação técnica](guia-de-revisao.md) detalha métricas, unidades, agregação e diagnóstico.

Ao final da suíte de sistema, a amostra Docker registrou 72,27 MiB e 9,93% de CPU para PostgreSQL e 56,63 MiB e 30,33% para MiniStack. São amostras pontuais após o ensaio.

A carga mediu de 8,16 a 27,20 operações/s em HTTP e de 2,50 a 4,71 operações/s em SQS para estes lotes. Todas as amostras tinham concorrência 6. Os percentis, CPU, RSS, recusas esperadas e ressalvas de metodologia estão no [relatório de desempenho](desempenho.md).

## Estado da entrega

O workflow provisiona a versão fixada do Bun, usa checkout fixado por SHA com permissões de leitura, roda o build e todas as suítes obrigatórias em sequência e verifica os candidatos ao versionamento. A sintaxe YAML, os eventos, as permissões e os nomes de scripts foram conferidos localmente. A execução no GitHub está pendente. [Workflow](../.github/workflows/verify.yml) · [Versão do checkout](https://github.com/actions/checkout/releases/tag/v4.2.2)

A branch local é main, com índice vazio, sem commits e sem remoto configurado. A exportação reúne 66 arquivos com fontes, migrations, testes, scripts, lockfiles, documentação e CI. Senhas de teste são efêmeras. O inventário conferiu exclusões, caminhos, assinaturas comuns de segredos, texto UTF-8 e os bytes de cada membro do pacote. O arquivo de revisão fica em `.tools/revisao-p5-p6.tgz`, com SHA-256 emitido pelo verificador. O projeto e o pacote permanecem locais.

## Limitações e proposta de release

MiniStack reproduziu FIFO, deduplicação, redelivery, visibilidade e redrive nos casos testados. IAM, quotas, falhas regionais e durabilidade do AWS SQS exigem homologação própria. O reinício validado substituiu processos com os containers ativos. O PostgreSQL de ensaio usa tmpfs. A semântica da outbox é entrega pelo menos uma vez e o consumidor final precisa deduplicar de forma durável. A autenticação externa está diferida conforme a seção 2. O endpoint, as credenciais sintéticas e os privilégios atuais atendem ao ambiente local.

A revisão proposta começa pela conferência do SHA-256 e pela reprodução das suítes por um revisor independente. Antes de uma publicação para avaliação, o responsável pode confirmar as regras de desenvolvimento assistido e o canal de submissão. Após autorização explícita, a proposta é publicar apenas os arquivos verificados, rodar o workflow no GitHub e identificar o snapshot aprovado para avaliação. Para uso com dinheiro real, o responsável pelo domínio precisa validar a reversão cruzada com os provedores, além de exigir durabilidade, autenticação, menor privilégio, homologação e testes de capacidade no ambiente de destino.

O Codex participou da implementação, da preparação dos ensaios, da documentação e da auditoria local. A revisão independente e a decisão de release pertencem ao responsável pelo projeto.
