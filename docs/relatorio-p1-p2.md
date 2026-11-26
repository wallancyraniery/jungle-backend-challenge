# Relatório de revisão de P1 e fundação de P2

## Revisão crítica da entrega anterior

A inspeção abrangeu as três classes originais, factories, getters, testes, scripts, manifests, documentação e estado Git. Money usa valor privado bigint, rejeita entrada decimal externa negativa, permite resultados internos com sinal e exige moeda coincidente. Wallet e WalletLedgerEntry isolam os instantes de tempo e congelam as fotografias. A abertura positiva gera um crédito com referências explícitas, a zerada devolve lançamento nulo e a versão inicial é 1. Movimentos de zero são inválidos. Reidratação preserva o estado sem repetir a operação. Mantivemos esses comportamentos.

Havia três lacunas concretas. A faixa monetária ainda não coincidia com um contrato persistível, o harness não executava lint nem build e o relatório antigo continha um caminho temporário específico. O domínio e o banco agora compartilham a faixa e a escala documentadas. Biome 1.9.4 verifica o código, o Bun produz um bundle importável e o README instala o runtime por versão, inclusive sem instalação global. As classes originais conservaram os testes, com ajustes de estilo indicados pelo linter.

A prova de reconciliação em memória usa um cálculo independente da operação de Money, percorre 1.296 sequências e uma mutação anterior no incremento da versão fez quatro testes falharem. Sua abrangência termina na transição local. Nesta etapa, somamos uma segunda reconstrução em SQL, conferência de contagem de lançamentos, comparação do resultado original após replay, testes de constraints por SQLSTATE e processos com conexões independentes.

Os diretórios locais `.agents`, `.aws` e `.codex` estavam presentes como pontos de ambiente somente leitura, com zero entradas visíveis na inspeção. Podem conter instruções locais, configuração de ferramentas e configuração de acesso a serviços em outros ambientes. A aplicação dispensa esses três diretórios. Eles estão ignorados na raiz e nenhum conteúdo de credencial foi lido. `.tools`, `node_modules`, `dist`, cobertura, configurações de ambiente e o arquivo de revisão gerado também ficam fora do conjunto candidato.

## Schema e proteção financeira

| Tabela | Chaves, restrições e finalidade |
|---|---|
| wallet | Chave primária id e UNIQUE(player_id, currency). Saldo exato não negativo, versão dentro da faixa inteira segura. Trigger diferida exige versão inicial 1 e pareia a mudança de saldo/versão ao lançamento correspondente. |
| wager_transaction | Chave primária id, FK para wallet e autorreferência para a transação resolvida. Chave de idempotência única e UNIQUE(provider_id, external_transaction_id). Checks de estado, resultado, referência, magnitude e identidade interna. Trigger impede alteração de identidades e de estado terminal. Índice único parcial por referência/tipo reserva apenas reversões processadas. Índices atendem a carteira, referência e varredura das pendências. |
| wallet_ledger_entry | FKs para wallet e transação. Unicidade por transação/carteira e por carteira/versão. A versão também permite percorrer o extrato em ordem. Checks de direção, saldos, magnitude e aritmética. Triggers conferem a origem, o saldo resultante e a correspondência com movimento processado; DML de alteração, exclusão e truncamento é bloqueado. |
| inbox_message | Chave primária composta por consumidor e mensagem, hash e marcas de recebimento/processamento. O conflito de hash aborta a unidade de trabalho. |
| outbox_message | ID do evento como chave primária, envelope JSONB, agregado e tipo consistentes com as colunas, tentativas e marcas de publicação. Índice parcial ordena somente eventos ainda não publicados pela próxima data de trabalho e ID. |

Os campos monetários usam um domínio SQL compartilhado. O mapeamento de cada uma das cinco entidades possui teste de reidratação. A primeira migration tem up/down explícitos e usa o histórico do migrator do MikroORM. A reversão remove as tabelas e os dados dessa versão. A checagem das relações que podem ser gravadas em momentos diferentes da mesma transação é diferida até o commit. O desenho e as alternativas estão na [arquitetura](../ARCHITECTURE.md) e as escolhas econômicas nas [regras financeiras](regras-financeiras.md).

## Como seguir uma aposta

1. A chave e a projeção canônica dos campos identificam a solicitação. O lock da carteira protege a leitura do saldo e a decisão financeira.
2. Uma identidade já registrada devolve o resultado persistido, inclusive o saldo daquela operação. Uma identidade conflitante gera erro. Quando a origem fornece um identificador de mensagem, o recebimento participa da mesma transação.
3. O domínio verifica moeda, identidade, referência, saldo e estado. Uma BET válida produz um débito; uma recusa conserva saldo e versão. A LOSS processada gera seu evento de resultado.
4. A unidade de trabalho escreve a decisão, o saldo e o lançamento quando houver movimento, além dos eventos pendentes. Uma falha posterior à escrita do saldo aborta o conjunto.
5. Para diagnosticar, consulte operação por identidade do provedor, confira o ledger por carteira e versão e confronte o saldo materializado com a soma de créditos menos débitos. A consulta independente está na função reconcile da suíte PostgreSQL.

## Verificações e limitações

O gate unitário de P1 foi concluído antes da implementação da migration. O gate integrado usa o PostgreSQL da imagem fixada no Compose, credencial aleatória por execução, dados sintéticos, porta dinâmica em loopback e armazenamento efêmero. Nenhuma conta AWS é necessária. O primeiro ensaio encontrou um erro de sintaxe PL/pgSQL em uma condição que verificava o incremento da versão. A expressão foi corrigida e a migration completa voltou a ser exercitada em banco vazio.

| Ensaio | O que foi verificado |
|---|---|
| Instalação, tipos, lint e build | Runtime Bun fixado, lockfile congelado, TypeScript estrito nos fontes, testes e CLI, lint com avisos tratados como falha e bundle da biblioteca. skipLibCheck está ativo porque declarações da versão fixada do ORM conflitam com exactOptionalPropertyTypes. O projeto mantém a opção estrita em seu próprio código. |
| Unidade | 51 testes em cinco arquivos com 7.814 asserções. Cobrem o recorte anterior, estados terminais, referências, moeda, zero, faixa, conflito de identidade, envelope, inbox e backoff da outbox. |
| Migrations e SQL direto | Up → down → up em banco vazio, nova chamada de up sem duplicar versão, rejeição de órfãos/duplicatas, faixa inválida, alteração de ledger e movimentos sem contrapartida no commit. |
| Atomicidade | Falha sintética na última escrita de evento, após gravar inbox, transação, saldo e lançamento. Verificadas as cinco tabelas e o sucesso da nova tentativa. |
| Concorrência e retomada | Três processos Bun independentes com barreira de partida disputaram duas apostas de 80 e um replay sobre saldo 100. O banco confirmou uma aplicação, uma rejeição e saldo final 20. Uma carteira diferente progrediu durante lock. Cinquenta submissões paralelas da mesma identidade produziram um movimento e o resultado persistiu após reconectar. |
| Referências | REFUND anterior à BET ficou pendente, foi resolvido após a chegada da BET e suportou replay. REFUND duplicado foi recusado e a outra modalidade de reversão seguiu a interpretação da seção 7. |
| Segurança e revisão | Inspeção de candidatos novos e rastreados, inclusive whitespace, assinaturas comuns de segredos, caminhos locais pessoais e arquivos ignorados. O roteiro de exportação verifica novamente cada membro do pacote. |

**Execução final em cópia limpa.** O bootstrap local instalou Bun 1.3.14. A árvore candidata foi copiada sem dependências nem build. Com cache vazio, `bun install --frozen-lockfile` instalou 112 pacotes. `bun run check` passou, o lint verificou 26 arquivos e a importação da biblioteca gerada foi exercitada. A suíte unitária terminou com 51 aprovações e zero falhas. A suíte de integração executou contra PostgreSQL 17.10 e terminou com **8 aprovações, zero falhas e 79 asserções**, em 18,91 s. Ao final, o container registrou **60,29 MiB de 320 MiB** e CPU de **7,11%** na amostra de docker stats. O harness encerrou o container e a rede exclusivos do ensaio.

Em um segundo projeto Compose descartável, os comandos públicos do README também foram executados. O catálogo SQL mostrou cinco tabelas financeiras após `bun run migrate up` e zero após `bun run migrate down`.

O número de asserções documenta a execução. O teste de 50 entregas usa chamadas paralelas e um pool de até cinco conexões; a prova de processos usa três runtimes distintos. A medição de memória do container é pontual, sem valor de pico. A coleta de CPU varia com a amostra. Os tempos desses testes não qualificam o throughput do serviço.

A credencial do Compose acumula poderes de DDL para os ensaios. O modelo de privilégios de implantação, migração com dados existentes, expiração agendada, contenção prolongada e recuperação operacional após morte de worker continuam abertos. O reinício exercitado nesta etapa foi uma nova conexão ao estado já confirmado. O teste de perda de publicação/ack exige o worker e o broker reais.

## Revisão humana e continuidade

O repositório segue em main antes do primeiro commit, com índice vazio e sem remoto. O inventário integral é emitido por `python3 scripts/review.py`. Foram verificados 45 arquivos candidatos. Os candidatos compreendem configuração e lockfiles, documentos em português brasileiro, domínio, persistência, migrations, Compose, ferramentas de revisão e suítes de testes. A verificação por assinaturas comuns complementa a inspeção humana de segredos e dados pessoais.

Comece pela [decisão de operação](../src/domain/wager-transaction.ts), pelas [regras de mensagem](../src/domain/messages.ts), pelo [envelope](../src/domain/integration-event.ts), pela [unidade de trabalho](../src/persistence/financial-store.ts), pelo [mapeamento](../src/persistence/mapping.ts), pela [migration SQL](../src/persistence/migrations/001-up.sql) e pelos [testes em PostgreSQL](../tests/postgres/finance.test.ts). O [README](../README.md) explica como exportar esses arquivos para outra máquina.

O Codex revisou e implementou as mudanças, escreveu e executou os testes e preparou os documentos. A aprovação do desenho e das interpretações pertence ao responsável. Na próxima etapa, propomos revisar primeiro o efeito econômico de reversões cruzadas e os limites das transações, depois integrar o caso de uso a HTTP e ao emulador SQS. Os primeiros ensaios de transporte devem cobrir morte após commit, redelivery, dois publishers e retomada sem perda de evento confirmado.
