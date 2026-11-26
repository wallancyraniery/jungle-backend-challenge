# Inspeção e validação de P0 e do recorte inicial de P1

## P0 em 25/11/2026

O diretório de trabalho era um repositório Git na branch `main`, sem commits, arquivos rastreados ou remoto configurado. O clone vizinho `../jungle-backend-challenge-spec` estava limpo e apontava para o repositório da Jungle Gaming. O blob calculado para seu README coincidiu com o registrado na revisão. A matriz contém o hash e o link permanente.

| Verificação | Resultado observado |
|---|---|
| Sistema e recursos | Ubuntu 26.04.1 LTS x86_64, kernel 7.0.0-44-generic, Intel Pentium 4417U, 4 CPUs lógicas disponíveis, 3,7 GiB de RAM total, cerca de 1 GiB disponível em uma amostra, 43 GiB livres no volume de trabalho. |
| Ferramentas | Git 2.53.0, Node 22.22.1, npm 9.2.0. O Bun estava ausente do PATH. O binário oficial Linux x64 baseline 1.3.14 foi instalado em diretório temporário para a validação. |
| Docker | Cliente e servidor 29.10.0, plugin Compose 5.8.0. A consulta ao daemon exigiu autorização do ambiente. Imagem postgres:17-alpine presente. A listagem não indicou imagem local com nome LocalStack ou MiniStack. |
| Domínio | Bun 1.3.14, TypeScript 5.9.3 e @types/bun 1.3.14 fixados. Execução de unidade independente de containers. |
| Stack futura | Sonda local abriu um contexto Nest 11.2.11, resolveu o ORM por injeção, gerou DDL PostgreSQL offline com MikroORM 6.6.19, carregou o adaptador Nest 6.1.2 e construiu um comando SQS com SDK 3.1177.0. |

A sonda tem dependências isoladas das de domínio. Para reproduzir, entre em `scripts/compatibility`, execute `bun install --frozen-lockfile` e depois `bun probe.mjs`. A conexão com PostgreSQL, o comportamento FIFO do emulador, as migrations e a troca de mensagens serão validados na fase de integração. A escolha entre LocalStack e MiniStack continua aberta até esse ensaio. A disponibilidade observada basta para a fase unitária.

Para repetir o inventário, use `git status --short --branch`, `git remote`, `git ls-files`, `git -C ../jungle-backend-challenge-spec rev-parse HEAD`, `sha256sum ../jungle-backend-challenge-spec/README.md`, `nproc`, `free -h`, `df -h .`, `docker version`, `docker compose version` e `docker image ls`. Capacidade livre varia entre execuções.

## P1 entregue para revisão

O domínio está em `src/domain`. Abertura com fundos, débito e crédito produzem o lançamento correspondente. O chamador recebe a nova carteira apenas quando as validações terminam. A referência da transação é um identificador nesta etapa. A [arquitetura](../ARCHITECTURE.md) descreve a decisão e contém um exemplo executável.

| Verificação executada | Resultado |
|---|---|
| Instalação limpa pelo lockfile | Copiados manifest, lockfile, tsconfig, fontes e testes para um diretório temporário sem node_modules. `bun install --frozen-lockfile --offline` com cache local instalou as cinco dependências diretas e transitivas. A sonda também foi reinstalada em diretório limpo com seu próprio lockfile. |
| `bun run check` na cópia limpa | Checagem TypeScript estrita concluída. Bun registrou 41 testes aprovados em três arquivos, zero falhas e 7.705 asserções. |
| `bun test --coverage ./tests/unit` | 100% das linhas e funções instrumentadas em src/domain. A medida cobre somente o código executado nesta suíte. |
| Reconciliação por sequência | Saldo inicial de 3 centésimos, quatro operações sucessivas com deltas de −4, −2, −1, +1, +2 ou +4 centésimos. Foram percorridas todas as 1.296 sequências, inclusive as que prosseguem após débito rejeitado. Cada prefixo confronta o saldo do agregado, a soma assinada do ledger e o saldo esperado por um cálculo inteiro independente. |
| Sensibilidade da suíte a regressões | Em cópia descartável, retirou-se o incremento da versão em Wallet.applyMovement. Quatro dos sete testes da carteira falharam, incluindo reidratação e reconciliação. O comando para repetir nesse cenário é `bun test ./tests/unit/wallet.test.ts`. |
| Exemplo do documento de arquitetura | Saída observada: `CREDIT DEBIT 20.00 BRL 2`. O cenário unitário também tenta um segundo débito de 80, verifica a recusa e confere saldo e versão após a falha. |


## Limites da evidência e autoria

Os resultados demonstram aritmética exata, consistência da transição local, isolamento das datas e imutabilidade das fotografias em memória. A unicidade por jogador/moeda ou por transação/carteira abrange várias operações persistidas. A disputa real de duas apostas sobre o mesmo saldo, a atomicidade SQL, a idempotência, a proteção do ledger contra alterações diretas e a recuperação após morte do processo continuam com critérios pendentes na [matriz](rastreabilidade.md). A faixa máxima persistível para valores monetários também depende da precisão escolhida para o banco. O tempo da suíte unitária não é uma medida de throughput do serviço.

Nesta etapa, o assistente Codex inspecionou a especificação e o ambiente, escreveu a implementação, os testes e a documentação, executou as verificações e preparou este relato. O responsável definiu o escopo e os pontos de revisão. A revisão técnica humana da implementação está pendente. A entrega termina neste recorte local de P1.
