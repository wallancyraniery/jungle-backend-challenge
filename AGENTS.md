# Desenvolvimento assistido

Leia o [README](README.md), as [decisões](ARCHITECTURE.md) e a [matriz de evidências](docs/rastreabilidade.md) antes de alterar o domínio. A revisão oficial identificada na matriz define os requisitos. Os limites de execução vêm do responsável pelo projeto.

1. Identifique a seção da especificação, a falha operacional possível e a evidência que distinguirá sucesso de falha.
2. Trabalhe dentro do recorte aprovado. O ponto de revisão atual termina em P7, na revisão independente anterior à publicação. Qualquer ampliação depende da revisão do responsável.
3. Escreva documentação em português brasileiro e identificadores de código em inglês. Mantenha dinheiro exato desde a entrada até a serialização. Preserve as dependências do domínio restritas à linguagem e à biblioteca padrão.
4. Execute a instalação pelo lockfile, a checagem de tipos e os testes descritos no README. Em fases com banco ou broker, teste as garantias correspondentes contra serviços reais e registre falhas e recuperação.
5. Atualize a matriz e o relatório com comandos, resultados, limitações e autoria assistida. Apresente o fluxo e as alternativas ao responsável e encerre no ponto de revisão combinado. Nesta etapa, alterações ficam na árvore de trabalho local.
