# Release Candidate P7

O candidato está preparado para revisão humana e autorização de submissão do desafio. A matriz classifica a persistência operacional de FAILED como parcial. As evidências locais sustentam as garantias financeiras e de recuperação no ambiente de avaliação. [Matriz de aceitação e falhas eliminatórias](rastreabilidade.md)

O revisor independente confirmou os hashes dos três pacotes anteriores, o inventário de 66 arquivos de P5/P6 e a sintaxe dos scripts. A inspeção estática corroborou precisão monetária, locks, integridade do ledger, atomicidade e idempotência. Bun e Docker estavam indisponíveis no ambiente do revisor. Os resultados de execução deste relatório vêm da revalidação local em cópia extraída.

## Decisões e correções

- **FAILED.** O domínio e o schema representam a transição terminal. A aplicação ainda carece de persistência de FAILED para uma falha permanente identificável. Um envelope inválido pode ir à DLQ sem resultado financeiro. Um comando válido pode chegar à DLQ após esgotar entregas sem obter aceite. Uma rejeição de negócio permanece REJECTED, incluindo referência que esgota seu limite. Uma decisão confirmada mantém seu estado mesmo se o ACK, a resposta HTTP ou a confirmação de publicação se perder. Usar exaustão como condição suficiente para gravar FAILED criaria risco de encerrar indevidamente uma operação já confirmada. [Tabela de estados](../ARCHITECTURE.md#estados-financeiros-e-falhas-de-transporte)
- **Diagnóstico.** Logs dos workers agora registram categorias fixas. O consumidor distingue ACK incerto depois do retorno do commit e conserva os IDs da operação. Uma regressão com PostgreSQL e MiniStack simula a falha no adaptador de ACK, verifica a sanitização e observa redelivery, replay, um débito e saldo de 75.00. [Teste de sistema](../tests/system/flows.test.ts)
- **Reversão cruzada.** A unicidade por tipo preserva a interpretação literal. Um REFUND e um ROLLBACK da mesma aposta podem produzir dois créditos contabilmente conciliados. A legitimidade econômica depende da confirmação do responsável pelo domínio. [Regras financeiras](regras-financeiras.md)
- **Durabilidade.** O banco do Compose usa tmpfs. A recuperação comprovada troca processos de aplicação mantendo PostgreSQL e MiniStack em execução. Parar ou reiniciar o container PostgreSQL perde o armazenamento do ensaio. AWS SQS e IdP externo permanecem fora da validação local.
- **Experiência de revisão.** O README ganhou diagrama, resumo de resultados e limites, com links para o guia, que inclui roteiro de demonstração e perguntas técnicas com referências.

## Gate local

| Verificação | Evidência |
|---|---|
| Instalação com lockfile congelado | Bun 1.3.14 instalado no ambiente executor. Dependências instaladas em diretório extraído. |
| Typecheck, lint, build e unidade | `bun run check`, 54 testes unitários. |
| Migrations, rollback e constraints | `bun run test:postgres`, 8 testes com PostgreSQL real. |
| HTTP, mensageria e resiliência | `bun run test:system`, 13 testes com PostgreSQL e MiniStack. |
| Concorrência e reinício | `bun run test:distributed`, uma jornada com duas frotas sucessivas de três serviços completos. |
| Demonstração | Provisionamento, migration, abertura, aposta, replay SQS, ledger, reconciliação, métricas, SIGTERM e remoção do Compose. |
| CI e arquivos | YAML, Bash, links locais, inventário, caminhos privados, assinaturas comuns de segredos e whitespace verificados localmente. |

A carga de P5/P6 foi preservada. P7 alterou o diagnóstico de exceções e adicionou um contador de falha de ACK. As políticas de processamento, publicação, retry e recuperação seguiram as mesmas. [Resultados de desempenho](desempenho.md)

## Entrega

A árvore local está na branch main, com índice vazio e sem commits ou remoto. Os campos Git user.name e user.email estão definidos. A CLI retornou sucesso na checagem de autenticação GitHub, com a saída suprimida. Isso confirma a sessão da CLI. O destino e a permissão de escrita ainda dependem da autorização de publicação.

O inventário definitivo pode ser reproduzido com `python3 scripts/review.py`. O pacote `.tools/release-candidate-p7.tgz` contém as fontes, migrations, testes, manifestos, lockfiles, CI e documentação inventariados. Diretórios locais de agentes, AWS e Codex foram inspecionados por metadados. O pacote exclui dependências instaladas, build, dados do banco, configurações privadas, logs e arquivos de revisão. O SHA-256 é calculado após a exportação.

A configuração de GitHub Actions roda verificação estática, build, unidade, integração PostgreSQL, sistema e frota distribuída. O checkout e as imagens estão fixados por SHA ou digest. A CI aguarda sua primeira execução no GitHub. [Workflow](../.github/workflows/verify.yml)

### Publicação após autorização

1. Confirmar visibilidade e destino, além do canal de submissão e das condições de desenvolvimento assistido.
2. Conferir o SHA-256, preparar o primeiro commit apenas com os caminhos do inventário e verificar o índice antes de confirmar.
3. Usar o nome `distributed-wagering-processor` e a descrição “Processador distribuído de transações financeiras com foco em integridade, concorrência, idempotência e resiliência. Desenvolvido para o desafio técnico da Jungle Gaming.”
4. Usar os tópicos `typescript`, `nestjs`, `bun`, `postgresql`, `mikroorm`, `aws-sqs`, `ddd`, `docker` e `distributed-systems`. Após push autorizado, acompanhar a execução da CI e entregar o link do snapshot pelo canal aprovado, com as limitações declaradas.

A autorização de commit e publicação é o gate pendente. A limitação de FAILED deve constar da entrega para avaliação. A validação econômica da reversão cruzada é condição para uso com dinheiro real.

O Codex auxiliou na implementação, nos testes e na documentação. O parecer independente descrito acima foi fornecido pelo responsável pelo projeto. A submissão, a apresentação e a decisão sobre as interpretações de negócio permanecem sob responsabilidade humana.
