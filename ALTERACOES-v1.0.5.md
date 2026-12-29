GDA Estoque — versão 1.0.5-vps.1

Mudanças
- Leitor de entrada: unidade conferida visível; caixa/unidade de estoque como padrão. A quantidade por caixa vem do cadastro, sem alterar quantidade e unidade do XML.
- Leitor de saída e leitura rápida: padrão na unidade de estoque do produto; escolhas explícitas de unidade mantidas.
- Configurações: Exclusão de carga junto de exclusão de nota/produto, somente administrador. Pesquisa por carga, nota e destinatário; seleção com confirmação.
- Exclusão desfaz o agrupamento e libera as notas. Não estorna movimentos de estoque. O documento anterior, leituras e vínculos são arquivados na auditoria. Notas já baixadas são remontadas sem nova baixa.
- Cargas com estornos ou inconsistências de vínculo são bloqueadas para revisão.
- Cada nova montagem tem identidade própria, mesmo reutilizando o número de uma carga excluída. Reservas de nota e bloqueio de duplicidade permanecem.
- Relatório por carga: notas/destinatários; consolidado por produto; produtos agrupados por nota. Os três modos têm visualização, PDF e Excel.
- Totais usam quantidades convertidas; embalagens diferentes ou histórico sem conversão são indicados, sem somar quantidades incompatíveis.
- XML de saída, direto e para conferência: a escolha manual identifica itens equivalentes ainda não resolvidos de todos os XMLs carregados. EAN tem prioridade; código é limitado ao emitente; descrição exata só é usada sem código e sem ambiguidades no lote. Produtos já vinculados não são sobrescritos. Correções do vínculo original atualizam os vínculos automáticos dependentes.
- O vínculo vale para o lote aberto de XMLs; não altera o EAN/código do catálogo nem cria uma regra permanente para futuras importações. Unidade, quantidade, validade e tipo de movimento ficam preservados.

Entrega e validação
- Pacote exclusivo de homologação. Não importa banco de teste na produção e não altera a produção durante a instalação.
- O instalador exige homologação atual na versão 1.0.4; confere isolamento dos bancos/volumes e dos contêineres, faz backup novo da cópia de teste e registra recibo com o ID real da imagem.
- A publicação oficial é uma etapa posterior à conferência na homologação e requer backup novo da base oficial. Não restaure backups antigos sobre os dados atuais.
- Casos de teste usam dados artificiais em PostgreSQL local gda_test; não houve acesso ao banco do cliente nem à VPS nesta preparação.
- Os áudios OGG não foram decodificados pela ferramenta disponível; os requisitos foram analisados a partir das transcrições fornecidas pelo usuário.

Pendência de dependência
- npm audit --omit=dev apontou 1 alerta alto preexistente em xlsx (importação/exportação de Excel), sem correção disponível via npm audit fix. Não foi resolvido nesta versão. Os arquivos XML desta validação foram produzidos artificialmente, sem dados reais do cliente.
