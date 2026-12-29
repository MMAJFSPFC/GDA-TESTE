# Validação da preparação para GitHub

Esta validação foi feita em uma cópia separada do projeto. Nenhum comando foi executado na VPS do cliente.

| Verificação | Resultado |
| --- | --- |
| SHA256 do pacote de origem 1.0.8 | Conferido com o registro da distribuição |
| Comparação de aplicação, testes e dependências com o ZIP | Arquivos preservados |
| `npm ci` | Concluído |
| `npm run lint` | Aprovado |
| `npm run build` | Aprovado |
| `npm test` com PostgreSQL 18.7 isolado | 64 passaram, 0 falhas, 1 teste opcional ignorado |
| Testes Python (`unittest discover`) | 33 passaram |
| `scripts/check-repository.py` | Aprovado nos arquivos versionados |
| Links locais dos documentos | Conferidos |
| Workflow na importação inicial | Somente verificação, sem job de publicação |

O teste opcional ignorado depende de um backup real. Os testes desta preparação usaram somente dados artificiais, sem contas ou dados de clientes. Os testes Python de operação simulam publicações em diretórios temporários; suas mensagens não representam operações na VPS.

Ambiente usado: Node.js 24.24.0 e PostgreSQL 18.7 temporário. O banco de testes foi encerrado após a execução. O CI do GitHub é uma execução separada, cujo resultado deve ser consultado em Actions após o envio.

O build mantém o aviso de bundle grande. A preparação não atualizou dependências nem constitui auditoria completa de segurança; o alerta conhecido de `xlsx` não foi corrigido aqui. A conferência automática de arquivos não substitui revisão de segredos e de permissões.

## Preparação posterior: autonomia de publicação

Gabriel solicitou habilitar a publicação de rotina para Matheus. O workflow preparado mantém verificações com `contents: read` e adiciona um job separado, após sucesso, com `contents: write` somente para marcar a main atual. Branches e pull requests não executam o marcador de produção.

Os testes Python dessa preparação passaram: **47 testes, zero falhas**. Eles incluem verificação sem escrita na instalação, exigência de backup com catálogo válido, recusa de volume/repositório incorretos, preparação sem ativação, hashes da cópia instalada e bloqueio de downgrade antes de construir/parar o app. São testes isolados com fixtures/mocks de operação, sem executar comandos na VPS. Não substituem a conferência do servidor real, do backup e da primeira publicação.

A comprovação de ativação da conexão é separada: requer resultado do configurador, chave pública cadastrada, timer e log da publicação, além de health com a revisão esperada. Não declarar esses passos executados apenas porque o código e os testes estão no GitHub.
