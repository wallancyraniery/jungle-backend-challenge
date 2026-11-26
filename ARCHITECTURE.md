# Arquitetura do núcleo financeiro

O saldo materializado permite consultar a carteira de forma econômica. O extrato permite reconstruir o saldo e investigar uma divergência. A unidade que o domínio entrega ao chamador contém o novo estado da carteira e o lançamento que explica a diferença.

## Fluxo transacional em P2

```mermaid
sequenceDiagram
    participant C as Chamador local
    participant S as FinancialStore
    participant D as Domínio
    participant P as PostgreSQL
    C->>S: Operação, chave e correlação
    S->>P: BEGIN READ COMMITTED e SELECT da wallet FOR UPDATE
    S->>P: Consultar identidades, inbox opcional e referência
    alt Replay compatível
        S->>P: Confirmar recebimento
        S-->>C: Resultado original
    else Nova operação
        S->>D: Decidir a partir do saldo protegido
        D-->>S: Estado, saldo observado e lançamento opcional
        S->>P: Gravar transação, saldo, ledger e eventos pendentes
        P->>P: Verificar constraints diferidas no COMMIT
        P-->>S: Commit ou rollback
        S-->>C: Resultado após confirmação
    end
```

MikroORM 6 mantém os metadados de persistência separados das classes financeiras. A porta local recebe objetos de domínio e cada operação cria seu próprio EntityManager. TypeORM também atenderia ao desafio. A escolha do MikroORM facilita tornar explícitos o escopo da transação e o lock pessimista. O projeto de compatibilidade de P0 permanece isolado das dependências de execução.

**Dinheiro persistível.** A faixa aceita vai de zero a 30 dígitos inteiros e dois fracionários para entradas e saldos. Resultados internos podem ser negativos até a mesma magnitude. Em memória usamos centésimos em bigint, com até 32 dígitos de magnitude. O bigint SQL de 64 bits encurtaria a faixa já exercitada em P0. PostgreSQL armazena numeric sem typmod no domínio financial_amount, com checks de faixa, escala exata e não negatividade. Essa escolha rejeita a terceira casa mesmo em SQL direto; numeric(p,2) poderia arredondá-la antes do CHECK. O driver lê texto decimal e o metadado ORM compara strings. O mapeador passa o texto à factory Money.from. A versão usa bigint SQL limitado ao máximo inteiro seguro de JavaScript e seu mapeamento numérico serve apenas ao contador.

**Ordem e isolamento.** Abertura insere a carteira e a unicidade por jogador/moeda arbitra aberturas simultâneas. Submissão obtém o lock da linha wallet antes de decidir sobre idempotência, inbox, operação e extrato. Uma leitura concorrente sob READ COMMITTED, ao adquirir o lock, observa o saldo confirmado pelo antecessor. Carteiras independentes podem progredir simultaneamente. Na retomada há uma leitura inicial do identificador da carteira, que é imutável. A transação relê a operação após adquirir o lock. Consultas a referências processadas leem estados terminais imutáveis. As chaves globais e a inbox também podem provocar esperas em índices únicos. O banco arbitra essas disputas.

Cada chamada altera uma carteira. Essa ordem reduz o risco de deadlock; qualquer futura operação entre carteiras precisará ordenar suas aquisições. Outros escritores e DDL podem introduzir ciclos ou espera prolongada. Um abort por deadlock (40P01) exige rollback e repetição da transação inteira com a mesma identidade. O adaptador propaga erros transitórios. HTTP devolve 503 ao chamador e o consumidor usa o orçamento de tentativas da fila. Lock otimista é alternativa a medir sob contenção, com custo adicional de reexecução.

**Proteção em profundidade.** O esquema de cinco tabelas, as relações e os índices estão descritos no [relatório](docs/relatorio-p1-p2.md). A migration SQL é a fonte de DDL, incluindo triggers diferidas que consultam as linhas irmãs no fechamento da transação. A substituição das migrations por geração automática de schema perderia essas garantias. UPDATE, DELETE e TRUNCATE do ledger são bloqueados para DML convencional. Um administrador com poderes de DDL pode remover proteções. O usuário criado pelo Compose serve aos ensaios de migration e aplicação; privilégios separados por função são uma pendência para implantação.

## Decisões implementadas

**Escala e moeda.** A fronteira aceita uma string decimal sem sinal, com parte inteira e exatamente duas casas. Zeros à esquerda são normalizados. Uma terceira casa gera erro de domínio e o chamador pode corrigir a entrada. Depois do parsing, `Money` guarda um inteiro `bigint` em centésimos da unidade. Soma, subtração, negação e comparação são exatas. A subtração pode produzir diferenças negativas para uso interno. A serialização recompõe o sinal e as duas casas e mantém a moeda. Uma biblioteca decimal permitiria outras escalas, arredondamentos e operações. O conjunto exigido pelo desafio cabe em operações inteiras. A escala dois vale inclusive para os códigos aceitos pelo catálogo `Intl` do Bun fixado. BRL e USD são exercitados. Uma política de moedas habilitadas para um provedor pertencerá à fronteira de entrada.

**Abertura e movimento.** Uma carteira nasce na versão 1. Na abertura positiva, o chamador fornece os identificadores do lançamento e da transação interna. A factory devolve a carteira e o crédito inicial. Na abertura zerada, ambos os identificadores são dispensados e o lançamento retornado é nulo. Cada crédito ou débito posterior exige magnitude positiva e identidade de transação e de lançamento. Uma aposta perdida sem efeito financeiro deverá passar pelo caso de uso sem invocar movimento.

```mermaid
flowchart TD
    A["Wallet atual + valor + referências"] --> B{"Moeda e valor válidos?"}
    B -->|Sim| C{"Saldo resultante ≥ 0?"}
    B -->|Não| F["Erro de domínio"]
    C -->|Não| F
    C -->|Sim| D["WalletLedgerEntry.create confere o antes e o depois"]
    D --> E["Retorno com lançamento e nova Wallet na versão seguinte"]
```

**Contrato de transição.** O agregado é imutável. Depois de `debit` ou `credit`, o chamador usa a carteira retornada para a próxima operação. A instância anterior serve de fotografia do estado. Em um agregado mutável, seria necessário coordenar a ordem de alteração dos campos e a emissão do lançamento. Aqui o chamador só recebe o par depois de verificadas as duas construções. Uma exceção preserva o estado de entrada. A imutabilidade permite derivar dois resultados de uma mesma fotografia. FinancialStore resolve essa disputa com lock por carteira e o teste multiprocesso verifica o resultado.

**Extrato e retomada.** A factory de lançamento verifica direção, sinal, moeda e a igualdade exata entre saldo anterior ajustado e saldo posterior. Data e referências ligam o movimento à carteira e à transação. Os campos são congelados em execução, os valores monetários são imutáveis e os getters de data devolvem cópias. A factory `rehydrate` reconstrói a fotografia persistida e conserva a versão e os identificadores. A carteira confere invariantes estruturais, como versão válida e saldo não negativo. Reidratar um lançamento pressupõe dados já validados pela persistência. É possível inspecionar sua aritmética com `isBalanced()`. O índice único do banco cobre a transação e a carteira.

## Exemplo executável

A partir da raiz, com o Bun indicado no README:

```sh
bun -e '
import { Money } from "./src/domain/money";
import { Wallet } from "./src/domain/wallet";
const brl = (amount) => Money.from({ amount, currency: "BRL" });
const { wallet, entry: opening } = Wallet.open({
  id: "wallet-1", playerId: "player-1", at: new Date(0),
  initialBalance: brl("100.00"), opening: { entryId: "e0", transactionId: "tx0" }
});
const next = wallet.debit({
  money: brl("80.00"), entryId: "e1", transactionId: "tx1", at: new Date(1000)
});
console.log(opening.direction, next.entry.direction, next.wallet.balance.toString(), next.wallet.version);'
```

A saída esperada é `CREDIT DEBIT 20.00 BRL 2`. Para investigar divergência, siga os identificadores da carteira, lançamento e transação. Confira a direção e a igualdade local de cada movimento, a continuidade entre saldos adjacentes e o total reconstruído desde a abertura. O teste de sequência usa um oráculo que soma as magnitudes serializadas por direção, independentemente de `Money.add` e do saldo final gravado no lançamento.

## Aplicação HTTP e mensageria local

```mermaid
flowchart LR
    H["HTTP no loopback"] --> A["FinanceApplication.submit"]
    Q["wager-transactions.fifo"] --> C["Consumidor, uma mensagem em andamento"]
    C --> A
    A --> P["PostgreSQL: carteira protegida por lock"]
    P --> R["Resultado persistido / commit"]
    R --> ACK["Consumidor confirma receipt handle"]
    P --> J["Agendamento de referência na mesma transação"]
    J --> P
    P --> O["Outbox confirmada"]
    O --> W["Publisher com lease e token"]
    W --> E["wager-events.fifo"]
    C --> D["wager-transactions-dlq.fifo"]
```

**Contratos e identidade.** Um único parser valida os campos financeiros das duas entradas. Identificadores externos têm até 200 caracteres, sem controles ou espaços nas pontas. Valores entram como strings decimais. A chave vem do header HTTP ou de data.idempotencyKey na mensagem. O hash segue a projeção canônica de negócio já descrita em [regras financeiras](docs/regras-financeiras.md). A mensagem SQS deve trazer messageId do envelope, tipo WagerTransactionRequested e occurredAt com fuso. O correlationId opcional assume o messageId quando ausente. O ID de transporte do SQS serve para diagnóstico de envelopes ilegíveis e transferência à DLQ. A inbox usa o ID do envelope e o nome do consumidor. Uma nova mensagem pode ser replay financeiro. O mesmo messageId com conteúdo financeiro divergente gera MESSAGE_ID_CONFLICT, rollback e DLQ. Alterações isoladas de metadados de transporte preservam a identidade lógica.

**Replay e consultas.** Operação terminal conserva o saldo observado quando foi decidida. Uma operação ainda pendente retorna 202 e saldo nulo. Após a resolução, a mesma submissão devolve o mesmo ID, a fotografia terminal e idempotentReplay verdadeiro. O saldo atual da carteira só aparece na consulta da carteira. O cursor do extrato codifica versão do formato, carteira e última versão vista em base64url. A próxima página usa versão estritamente menor. Inserções posteriores não deslocam os lançamentos já percorridos. O cursor serve à navegação; autorização cabe à camada de identidade.

**Reconciliação.** Uma única instrução SQL lê a carteira e soma créditos menos débitos no mesmo snapshot MVCC. Subtração e soma usam numeric PostgreSQL e chegam à resposta em texto decimal. O sinal da diferença corresponde a saldo registrado menos saldo calculado. Divergência retorna consistent falso e emite reconciliation_divergence com carteira e correlação. A consulta é somente leitura.

**Autenticação.** O desafio admite diferir o IdP. O guard HTTP aceita acesso local por padrão e expõe HttpIdentityPort para verificar um bearer externo, escopos e a associação da identidade autenticada ao provedor/recurso. Health fica aberto. Mensagens passam por validação de contrato e domínio usando a identidade declarada no canal interno. A configuração atual exige ambiente de avaliação local e confiável.

### ACK, tentativas e DLQ

O consumidor recebe uma mensagem por vez, espera de até 1 s em receive e visibilidade de 20 s. O SQL limita espera por lock a 2 s e instrução a 5 s. A concorrência cresce por instâncias. O recebimento confirmado pela inbox, inclusive aceite de referência pendente, precede o ACK. Uma rejeição de negócio confirmada também recebe ACK. Falha ao confirmar a exclusão deixa a mensagem elegível para redelivery. SIGTERM interrompe novas iterações e aguarda o processamento ou o retorno da chamada em andamento. Uma operação excepcionalmente longa pode superar a visibilidade; a proteção financeira continua no banco.

Envelope inválido ou conflito permanente vai à DLQ antes da exclusão do original. Falhas transitórias usam ChangeMessageVisibility com esperas de 1, 2 e 4 s antes da quarta entrega. A última tentativa encaminha à DLQ; a política nativa de redrive com maxReceiveCount 4 também cobre consumidores que morrem antes de completar a classificação. Uma carteira ainda ausente pode aparecer em nova tentativa. A cópia para DLQ e o ACK são chamadas distintas; uma falha entre elas admite entrega repetida no destino. Credenciais do signer são marcadores sintéticos fixos e o endpoint do SDK é construído exclusivamente em loopback.

### Outbox e referências

**Publicação.** Um UPDATE com CTE e FOR UPDATE SKIP LOCKED reserva um evento por vez e confirma o token e o vencimento do lease antes da comunicação externa. O lease dura 10 s. O SDK usa uma tentativa por chamada, com timeout de requisição de 4 s. A confirmação e o reagendamento exigem o token corrente e lease ainda vigente pelo relógio do PostgreSQL. Se o envio terminar depois do prazo, o evento continua elegível a outro publisher, mesmo quando ninguém renovou a reserva. Uma queda libera o trabalho pelo vencimento; perda de resposta do broker ou queda após o envio pode duplicar a entrega. Uma falha de envio libera o lease e persiste backoff exponencial de 1 a 60 s. O evento permanece pendente até confirmação. O envelope e o ID de deduplicação usam o eventId persistido. A fila de eventos é distinta da fila de comandos; consumidores de eventos precisam deduplicar esse ID de forma durável. O sistema não oferece exactly-once nem ordenação global entre publishers.

**Referências.** A migration 002 cria reference_retry e inclui pendências existentes. O mesmo commit cria ou encerra o agendamento e os eventos correspondentes. A primeira tentativa vence em 1 s; as seguintes aguardam 2, 4, 8, 16, 32, 60 e 60 s. Na oitava tentativa avalia-se a referência uma última vez. Ausência ou pendência persistente resulta em REJECTED com REFERENCE_NOT_FOUND. A janela nominal de 183 s limita a retenção em condições normais e evita esperar indefinidamente por uma referência inexistente. Durante indisponibilidade, o relógio pode avançar sem gastar tentativas. Referência incompatível ou terminal recusada gera INVALID_REFERENCE. Cada worker seleciona uma carteira com SKIP LOCKED e relê o trabalho devido após adquirir o lock; preserva a ordem carteira → operação. Tentativa, novo vencimento e resultado são persistidos juntos. O laço ocioso aguarda 500 ms.

**Observabilidade.** Os logs JSON trazem apenas campos selecionados: correlação, IDs aplicáveis, código de falha e observação numérica. Há contagem por status, replays, retries, DLQ, conflitos de lock, divergências e referências, além de observações de latência de processamento e atraso no instante de publicação. O mapa em memória agrega por nome fixo de métrica; IDs aparecem apenas nos logs. GET /metrics expõe histogramas cumulativos e consulta as fontes compartilhadas no instante da coleta. Uma falha síncrona ao escrever o log é contada e isolada do commit e do ACK. O histórico das séries depende de coleta externa. Veja o [catálogo e roteiro de diagnóstico](docs/guia-de-revisao.md).

### Orçamento de conexões e operação com várias instâncias

Cada processo completo compartilha um pool de até cinco conexões entre HTTP, consumidor, publisher e resolução de referências. A disputa de saldo pega primeiro a linha da carteira. O banco arbitra chaves globais que duas carteiras diferentes tentam reivindicar. A transação de reserva do publisher termina antes da chamada ao broker. O encerramento interrompe novas iterações e espera as chamadas em andamento. Uma visibilidade vencida pode levar a uma entrega concorrente enquanto o consumidor original ainda trabalha. A unicidade durável continua necessária.

O Compose limita o PostgreSQL a 25 conexões. Três processos e o harness têm teto combinado de 20. Há conexões reservadas pelo servidor. Aumentar o número de réplicas exige rever pools, folga para administração e capacidade do banco. O gate exercita lock ocupado, progresso de outra carteira e espera com timeout. Uma amostra de lock_conflict conta apenas abortos reconhecidos, não cada espera bem-sucedida.

A coleta global executa uma agregação sobre a outbox pendente e consulta os atributos da DLQ em paralelo. As consultas usam os mesmos limites dos clientes locais e rodam só no scrape. Uma falha omite o valor daquela fonte e sinaliza indisponibilidade. A rota financeira não faz consulta de métricas.

### Estados financeiros e falhas de transporte

| Situação | Estado e ação operacional |
|---|---|
| Envelope inválido ou conflito permanente de identidade | A entrada é recusada. No SQS, o consumidor envia à DLQ antes de tentar o ACK. O conflito preserva qualquer operação anterior. |
| Comando válido ainda sem aceitação financeira | A ausência da carteira ou falha com rollback deixa o comando sem resultado novo. A tentativa SQS pode voltar pela visibilidade. Identidade no envelope, por si só, não comprova aceitação pelo banco. |
| Rejeição de negócio após aceitação | A transação fica REJECTED com código estável e evento confirmado. O consumidor dá ACK. Uma referência que esgota o limite normal termina com REFERENCE_NOT_FOUND. |
| Falha transitória | Em SQS ocorre retry com backoff quando possível. A entrega esgotada pode seguir à DLQ. No HTTP, o cliente pode consultar a identidade externa e repetir a mesma chave com o mesmo conteúdo. |
| Transação identificável com falha permanente de infraestrutura | A transição para FAILED é modelada e testada no domínio. O fluxo operacional ainda carece de persistência auditável dessa transição. A DLQ indica falha de entrega ou processamento. Um trabalho de referência com exceção de infraestrutura mantém o estado persistido e é retomado quando o banco permitir, pois a tentativa incompleta não confirma. |
| Operação confirmada com ACK, resposta HTTP ou publicação incertos | A fotografia financeira permanece. A mesma chave permite consultar ou recuperar o resultado original. O consumidor pode receber novamente. A outbox repete com o mesmo ID quando a confirmação de envio ficou incerta. |

Contagem de entregas e timeout não provam rollback de um commit cujo resultado se perdeu no transporte. Registrar FAILED nesse ponto poderia encerrar uma operação já confirmada. Uma futura transição operacional exige comprovar a identidade e o estado sob lock e confirmar o diagnóstico na mesma transação dos registros de auditoria. A revisão aceitou a lacuna explícita neste candidato para preservar as garantias do commit.

Os workers registram falhas com categorias fixas para conflito de lock, timeout, indisponibilidade do banco, conexão e erro genérico. O publisher distingue falha de envio. O consumidor registra `command_ack_uncertain` com a correlação e os IDs da operação quando o ACK falha depois da confirmação financeira. O log omite mensagem de exceção, stack, instrução SQL, corpo e receipt handle.

O Compose monta os dados do PostgreSQL em tmpfs. Parar ou reiniciar o container descarta a base. As evidências de recuperação preservam os containers e substituem os processos da aplicação.
