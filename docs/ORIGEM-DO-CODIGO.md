# Origem desta importação

O snapshot inicial foi recuperado do pacote completo **GDA-Atualizacao-v1.0.8.zip**.

- Versão em `package.json`: `1.0.8-vps.1`.
- Tamanho do ZIP de origem: 1.283.653 bytes.
- SHA256 do ZIP: `293ff15813c959db7100275b5fa9355dde29faaa8f90370648a4dc21998aaf73`.
- Conteúdo cumulativo: funcionalidades anteriores, devoluções/valores, correções de XML direto e inventário por estoque.

Para organizar o repositório, foram atualizados README, guias de colaboração, instruções de agentes, exemplo de ambiente, exclusões de arquivos e workflow de verificação. Arquivos de aplicação, regras de negócio e dependências da versão 1.0.8 foram preservados.

Este registro comprova a origem do código compartilhado, não o estado do servidor. A versão/revisão em produção precisa ser conferida na VPS antes de qualquer atualização.

Documentos de validação anteriores são históricos. Resultados da preparação atual e do CI são evidências separadas. Um commit não altera a versão da aplicação ou o estado da VPS por si só.

## Preparação da publicação autônoma

Após a importação, Gabriel autorizou preparar o fluxo em que Matheus publica atualizações de rotina sem depender de sua disponibilidade. Foram atualizados workflow, documentação e controles de operação, adicionando configurador com verificação sem escrita, testes da preparação/ativação e bloqueio de downgrade automático. Regras de negócio e dependências da aplicação não foram alteradas nessa preparação. A conexão na VPS só é considerada ativa depois da execução administrativa e da conferência da revisão publicada.
