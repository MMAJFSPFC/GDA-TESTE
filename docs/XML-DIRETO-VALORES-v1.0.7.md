# GDA 1.0.7 — XML direto e valores

Preparado em 22/12/2026 sobre o código 1.0.6 confirmado em produção. Este documento não confirma instalação da 1.0.7 no servidor.

## Entrada direta com o mesmo padrão da conferência

As opções A e B usam o mesmo componente de importação e o mesmo caminho de validação no servidor. Compartilham importação de múltiplos XMLs, identificação/vínculo/cadastro de produtos, edição de dados, quantidade/unidade, lotes, validade, palete, estoque de destino, tipo de entrada, observações, filtros de erros e regras de devolução. A opção de planilha do formulário também segue o modo escolhido.

- Opção A: registra pendência e não altera saldo até a conferência/aprovação.
- Opção B: o botão CONFIRMAR ENTRADA DIRETA NO ESTOQUE efetiva a quantidade revisada imediatamente. Não cria tarefa para o leitor nem leitura/conferência fictícia.

A confirmação direta valida o lote inteiro e grava entradas, saldos, lotes, histórico de notas, bloqueios de duplicidade e auditoria numa transação. Um item inválido impede o lançamento; falha de gravação desfaz toda a transação. Repetir a confirmação com os mesmos dados não gera uma segunda entrada. Alterar o conteúdo de uma confirmação já usada é recusado. Notas importadas ou reservadas para conferência são bloqueadas, inclusive na disputa entre solicitações concorrentes.

A entrada mantém os dados de emissão do XML, mas usa o dia da efetivação em Brasília como data operacional. Devolução sem retorno continua documental e não cria lote/saldo; com retorno respeita NORMAL/GDA/IMPRÓPRIO por item. A contagem de lotes do histórico considera somente lotes físicos.

O endpoint anterior de confirmação XML foi mantido para compatibilidade com outros fluxos. A interface de entrada da Opção B agora utiliza o caminho compartilhado com A. Saídas, montagem de cargas e leitor conservam seus fluxos.

## Correção reproduzida no valor da carga

Em registros legados com entrada CX, estoque CX e fator de embalagem maior que um, o relatório já tinha a quantidade em unidades, mas aplicava novamente o fator ao calcular o valor. Exemplo artificial reproduzido: 2 caixas de 12 unidades, R$ 5 por unidade; o código anterior exibia R$ 1.440 em vez de R$ 120.

A quantidade canônica em unidades passa a ser mantida explicitamente; a conversão ocorre uma única vez. A tela e o Excel/PDF utilizam a mesma função. O cálculo dos três formatos de carga (por nota, por produto e produtos por nota) foi validado, inclusive quando o cadastro atual usa outro fator. Os rótulos distinguem unidades base de caixas.

Valores por unidade e caixa não são somados entre si: são representações do mesmo preço. O total da movimentação usa quantidade base × valor da unidade. O indicador do estoque atual continua separado, com preço do cadastro atual; a devolução preserva o preço do XML/cadastro do lançamento. Dados históricos e preços cadastrados não foram reescritos automaticamente.

O usuário ainda não forneceu um caso real com nome do relatório, produto e totais esperado/exibido. A correção acima é o defeito reproduzido e testado; outro erro específico precisa desses dados para ser confirmado.

## Validação local

- TypeScript e build de produção aprovados.
- 55 testes JavaScript/TypeScript: 54 aprovados, zero falhas, um skip opcional de dump real. PostgreSQL 18 isolado gda_test, somente dados artificiais.
- 32 testes Python aprovados, incluindo backup antes da troca, preservação do banco e retorno da imagem em falha.
- Playwright: grades A/B equivalentes, destino obrigatório, A sem saldo e B com entrada imediata/sem tarefa; valor R$ 120 na tela/Excel do cenário legado; devoluções, PDF/Excel, vencimentos/impróprios; regressões de XML sem EAN, carga, exclusão e leitor de caixas. Sem erros JavaScript.

## Aplicação oficial

O pacote completo GDA-Atualizacao-v1.0.7.zip e o iniciador GDA-atualizar-v1.0.7.py são enviados à VPS. O iniciador confere o SHA256, extrai gda-vps-v1.0.7 e executa scripts/update-current.py. Sem --apply, só verifica; com --apply, exige a produção saudável 1.0.6-vps.1.

O instalador compila com o app ligado, pausa somente o app para um backup atualizado, confere o catálogo do dump e troca somente imagem/contexto da aplicação. PostgreSQL, volume oficial e .env são mantidos. Verifica contas, contagens de registros, imagem, contêiner/volume do banco e saúde. Backup e recibo ficam em ~/gda-migracao/gda-vps-final-20261208/backups.

Em falha, tenta retornar à imagem/configuração anterior; não restaura banco automaticamente. A pausa depende do backup/inicialização. O catálogo do dump verificado não é um ensaio completo de restauração. Não há conexão GitHub/VPS comprovada nesta preparação; nenhum push ou notificação foi criado.
