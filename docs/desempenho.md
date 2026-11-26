# Desempenho local

`bun run test:load` inicia PostgreSQL 17.10 e MiniStack 1.5.44 com os digests do Compose. Host Ubuntu x86-64 com quatro CPUs lógicas e 3,7 GiB de RAM, Bun 1.3.14, Docker 29.10.0 e Compose 5.8.0. Cada container tem limite de uma CPU, com 320 MiB para PostgreSQL e 384 MiB para MiniStack. O Bun roda no host.

Os oito ensaios usaram 36 comandos, concorrência 6 e quatro carteiras para os cenários de carteiras independentes e de fila. Consulte `LOAD_REQUESTS`, `LOAD_CONCURRENCY` e `LOAD_WALLETS` em [load.ts](../scripts/load.ts). Cada instância faz um aquecimento com abertura, aposta e reconciliação. As carteiras do ensaio começam em 5000.00 BRL e têm identificadores sintéticos novos. O gerador usa uma janela fechada de operações em andamento e distribui as requisições HTTP em round robin. Cada oitavo comando fora do cenário de duplicatas é uma recusa esperada por falta de saldo.

Latências HTTP medem requisição e leitura do resultado. SQS mede envio e observação do resultado terminal, consultado por HTTP a cada 25 ms entre sondagens. Essa medição inclui fila e custo de consulta. Vazão conta comandos concluídos por segundo, incluindo replays e recusas esperadas. Percentis usam posição acumulada arredondada para cima. O atraso máximo da outbox usa published_at menos occurred_at em PostgreSQL, após drenar todos os eventos do lote. Valores abaixo estão em milissegundos, exceto vazão e RSS.

| Cenário | Instâncias | Duração | Vazão/s | p50 | p95 | p99 | Atraso máximo | CPU da frota, ms | Maior RSS amostrado, MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| HTTP, uma carteira | 1 | 4001.49 | 9 | 610.43 | 997.85 | 1073.75 | 4670.36 | 3650 | 153.12 |
| HTTP, quatro carteiras | 1 | 1323.71 | 27.2 | 200.08 | 298.93 | 348.92 | 1935.52 | 1740 | 159.89 |
| HTTP, aposta repetida | 1 | 1347.27 | 26.72 | 179.41 | 444.83 | 472.71 | 803.63 | 1330 | 172.24 |
| SQS, quatro carteiras | 1 | 14374.75 | 2.5 | 2289.31 | 3899.72 | 3941.88 | 1853.53 | 9850 | 190.24 |
| HTTP, uma carteira | 3 | 4412.76 | 8.16 | 565.69 | 1560.32 | 1589.62 | 1894.01 | 6440 | 432.18 |
| HTTP, quatro carteiras | 3 | 2623.89 | 13.72 | 395.09 | 609.46 | 677.38 | 1189.85 | 4680 | 459.49 |
| HTTP, aposta repetida | 3 | 1361.56 | 26.44 | 200.59 | 378.92 | 382.87 | 512.83 | 2440 | 466.7 |
| SQS, quatro carteiras | 3 | 7637.06 | 4.71 | 1142.09 | 1668.87 | 1936.53 | 1546.56 | 10600 | 480.52 |

Cada lote de duplicatas aplicou 1 débito, devolveu 35 replays e publicou 2 eventos. Os demais aplicaram 32 débitos, recusaram 4 por saldo insuficiente e publicaram 68 eventos por lote. Todos tiveram zero erros técnicos e zero abortos classificados como conflito de lock. Cada carteira conciliou com o saldo e a quantidade esperada de lançamentos. A saída `LOAD_RESULT` inclui essas contagens e a taxa de erro por lote.

A CPU é a soma do tempo de usuário e sistema da frota durante a janela. O RSS é a soma das amostras por processo a cada 100 ms e nas bordas, com possível contagem de páginas compartilhadas. Uma amostra Docker após o último ensaio indicou PostgreSQL em 17,86 MiB e 15,51% de CPU, e MiniStack em 20,50 MiB e 37,84% de CPU. Esses dados dos containers são instantâneos e posteriores à janela.

Três consumidores coincidiram com maior vazão SQS e menor atraso máximo de publicação nos quatro ensaios. HTTP para quatro carteiras perdeu vazão nesta execução enquanto aumentou o consumo de CPU da frota. A série em carteira única continua sujeita à serialização por linha. A execução única, o tamanho da amostra e a ausência de perfis por estágio impedem atribuir causalidade às diferenças numéricas. As duas frotas compartilharam os serviços em sequência, com dados residuais e aquecimento por instância. O ensaio mede uma carga curta em host compartilhado e ambiente local. Não estabelece capacidade sustentada ou metas de produção.
