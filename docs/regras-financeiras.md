# Decisões do domínio financeiro

A revisão oficial está fixada na [matriz](rastreabilidade.md). As interpretações abaixo tornam explícitos os casos em que o texto admite mais de uma leitura.

| Entrada | Regra e efeito |
|---|---|
| OPENING | Origem interna, reservada ao crédito positivo na criação da carteira. O provedor sintético `@opening` e o prefixo de chave `@opening:` distinguem essa identidade. A versão inicial continua 1. |
| BET | Exige valor positivo e saldo disponível. Debita o valor integral. Aposta com referência é inválida. |
| WIN | Crédito positivo. Quando informada, a referência identifica uma BET processada. |
| LOSS | Resultado informativo. Aceita magnitude não negativa, inclusive zero, sem mudar saldo ou versão. Aceita referência opcional à BET seguindo a mesma validação de WIN. Esta última é uma interpretação de domínio. |
| REFUND | Credita exatamente o valor da BET referenciada. |
| ROLLBACK | Inverte o efeito da referência processada, com magnitude integral. Credita para BET, debita para WIN e REFUND. Débito que excede o disponível resulta em REJECTED. |

Referências usam o identificador **externo** dentro do provedor. Exigem o mesmo provedor, jogador, carteira, moeda e rodada. O jogo integra o hash, mas o item 2 da seção 7 não exige igualdade do jogo. Uma autorreferência é inválida. Ausência da referência ou referência elegível ainda pendente produz PENDING_REFERENCE. Uma referência terminal rejeitada ou falha é inválida.

**Reversão cruzada.** O item 4 da seção 7 limita a reversão por *tipo*. Aplicamos uma vez REFUND e uma vez ROLLBACK à mesma BET. Essa leitura permite registrar dois créditos para a mesma aposta. A legitimidade econômica do segundo crédito depende de validação pelo responsável pelo domínio. Com saldo 100, BET de 20, REFUND de 20 e ROLLBACK da mesma BET de 20, o resultado é 120. Se o ROLLBACK apontar ao REFUND, seu efeito é débito. Uma regra de exclusão mútua entre tipos mudaria o contrato econômico e exige confirmação da Jungle Gaming. Uma tentativa rejeitada não consome a possibilidade de uma reversão posterior com outra identidade.

**Estado.** A factory externa nasce em PENDING. O processamento a partir de PENDING ou PENDING_REFERENCE pode aplicar, rejeitar, manter a pendência ou registrar falha permanente de infraestrutura. Expiração com REFERENCE_NOT_FOUND exige PENDING_REFERENCE. PROCESSED, REJECTED e FAILED encerram o ciclo. O domínio devolve uma nova fotografia em cada transição. Reidratação conserva a fotografia, incluindo o resultado monetário original. O chamador de persistência precisa obter o estado sob lock antes de decidir.

**Identidade.** A chave fornecida identifica globalmente a solicitação. A combinação provedor/identificador externo identifica a operação daquele provedor. SHA-256 incide sobre UTF-8 do JSON compacto de campos de negócio em ordem lexicográfica, inclusive referência nula, valor normalizado e moeda. Exclui chave, ID interno, data de recebimento e transporte. Replay exige a mesma chave e o mesmo hash. Reutilização conflitante produz IDEMPOTENCY_CONFLICT.

**Códigos.** INSUFFICIENT_BALANCE identifica débito de aposta recusado, REVERSAL_INSUFFICIENT_BALANCE identifica reversão de crédito sem cobertura. ALREADY_REVERSED indica repetição do tipo, INVALID_REFERENCE indica referência incompatível e REFERENCE_NOT_FOUND indica expiração. WALLET_MISMATCH e CURRENCY_MISMATCH identificam divergências da identidade financeira. AMOUNT_OUT_OF_RANGE protege a faixa persistível. INFRASTRUCTURE_FAILURE destina-se a falha permanente. Erros de validação externa e tentativa de transicionar estado terminal são erros de domínio distintos de uma rejeição aceita para auditoria.

**Mensagens.** A inbox conserva a identidade composta, o hash e a marca de processamento. A outbox carrega uma cópia do envelope do evento, com identificação, correlação, causalidade opcional, instante ISO, tipo, versão e dados JSON. As tentativas usam backoff de 1, 2, 4, 8, 16, 32 e depois 60 segundos; o teto limita o intervalo de diagnóstico. O worker de referências usa oito tentativas persistidas. O transporte local e a política de expiração estão descritos na arquitetura.

Na revisão P3/P4 foi mantida a leitura literal da unicidade por tipo. A igualdade entre saldo e soma do ledger prova **consistência aritmética** inclusive quando os dois créditos são registrados. A **legitimidade econômica** do segundo crédito depende do significado contratual dos dois comandos para aquele provedor. A alternativa seria uma única reversão econômica por BET, independentemente do tipo; ela recusaria parte das operações aceitas na leitura atual. Antes de uso em produção, o responsável pelo domínio deve decidir com os provedores qual interpretação representa a obrigação financeira.

O ensaio distribuído cobre a disputa entre dois REFUND e um ROLLBACK da mesma BET de 25.00. Com abertura de 100.00, o saldo passa por 75.00 e termina em 125.00 após as duas reversões de tipos diferentes. Um ROLLBACK do REFUND aplicado reduz o saldo a 100.00. O replay da BET permanece em 75.00. O teste verifica tanto os valores esperados quanto a soma independente dos lançamentos. A decisão sobre exclusão econômica entre tipos continua pendente de validação pelo responsável pelo domínio.

O uso operacional de FAILED permanece parcial. O método `fail()` e as constraints representam a transição terminal de infraestrutura. O fluxo HTTP/SQS faz rollback quando a tentativa falha antes do commit e preserva a decisão quando o transporte falha depois dele. Esgotar entregas pode levar à DLQ sem criar um registro FAILED. A decisão foi manter essa distinção explícita no Release Candidate. Consulte a [tabela de estados e ações](../ARCHITECTURE.md#estados-financeiros-e-falhas-de-transporte).
