# Validação da 1.0.4

28 testes de TypeScript/datas/filtros e PostgreSQL/HTTP passaram; um teste opcional de comparação de snapshot antigo ficou ignorado por falta de GDA_SOURCE_BACKUP. Nenhuma falha. TypeScript e build de produção aprovados.

Novos casos: histórico filtrável sem notas disponíveis, CNPJ com/sem máscara, vários destinatários, datas distintas em Brasília, combinação produto/destinatário na MESMA nota, placa/carga/modalidade/situação e quantidade, lista exata de NFs, validação dos intervalos e metadados de importação/vínculo produto-NF no relatório legado.

Chromium com app e PostgreSQL reais locais: popup aceita digitação e fecha por Esc/X; pesquisa com zero notas e histórico existente; filtros combinados em ambas as tabelas; seleção de dois destinatários; NF, datas, produto, carga, modalidade/situação, placa ausente e quantidade; limpar filtros; erro de API persistente e nova tentativa; seleção/montagem de duas notas sem baixa antecipada, cancelamento preservando saldo; viewport móvel. Zero erros JavaScript. Os uploads no navegador do cliente e execução real do instalador Docker na VPS não são comprovados por este ensaio.

Doze testes Python do instalador passaram: seis de isolamento e seis de fluxo (preflight da 1.0.3, rejeição da 1.0.2, ativação somente no teste com ID real gravado, recuperação da imagem anterior, interrupção ao pausar e repetição idempotente da versão atual). Simulações de Docker validam o controle de fluxo; não representam ativação real.

Comparados byte a byte com 1.0.3, sem alterações: movementRoutes, xmlImportRoutes, entryConferenceRoutes, exitConferenceRoutes, loadCandidates, postgresDocumentStore e database. loadRoutes só recebeu dados adicionais em GET /loads para pesquisar datas e produtos nos registros anteriores. Não houve mudança de schema, migração de dados ou handlers de baixa.

Dependências mantidas. A análise anterior registrou xlsx com vulnerabilidade alta e quatro dependências moderadas na cadeia PWA. A remediação permanece pendente, sem npm audit fix --force nesta correção de interface. Não declarar ausência de vulnerabilidades nem auditoria completa.
