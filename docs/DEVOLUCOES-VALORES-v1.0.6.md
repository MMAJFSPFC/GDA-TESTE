# GDA 1.0.6 — devoluções e valores

Preparado em 21/12/2026. Esta documentação descreve o código; não confirma publicação na VPS.

## Devoluções

Nas entradas individuais, em massa, XML direto e XML para conferência, selecione o tipo DEVOLUÇÃO. Informe a nota de saída de referência, um dos dez motivos em letras maiúsculas e se cada item retorna ao estoque. A referência padrão do XML pode ser alterada por item.

- SIM: selecione NORMAL, GDA ou IMPRÓPRIO para cada item. A entrada direta efetiva na confirmação; com conferência, só após a aprovação da contagem.
- NÃO: registra quantidade, referência, motivo e valores no histórico, com quantidade física zero no livro de estoque. Não cria lote nem modifica saldo/palete. Na modalidade com conferência, também aguarda a conclusão para registrar.
- Corrija uma devolução efetivada por estorno e novo lançamento. A edição genérica de quantidade é bloqueada para manter referência, quantidade física e valores coerentes.
- Datas operacionais continuam sendo as de cadastro/efetivação em Brasília; a data de emissão original é preservada.

O relatório DEVOLUÇÃO busca por número da nota de devolução ou pela nota de saída referenciada. Filtra confirmadas/estornadas/todas, lista produtos, quantidades, unidade, preço, total do item, origem do valor, motivo e destino. Permite Excel e PDF. O total confirmado exclui estornos e avisa quando houver itens sem valor.

## Valores

O cadastro possui valor opcional por unidade e por caixa, vinculados à quantidade por caixa. Preencher um calcula o outro; o servidor valida a consistência. Zero é um valor válido; vazio é NÃO INFORMADO.

A devolução prioriza vUnCom/vProd do XML. Na ausência, registra o valor do cadastro vigente naquele lançamento. O preço da devolução fica preservado mesmo se o cadastro mudar. Valores são calculados com centavos e rateados entre lotes sem perder o total do XML.

Os demais relatórios usam o cadastro atual, com valor da unidade, da caixa, da quantidade filtrada e do estoque atual (NORMAL + GDA + IMPRÓPRIO). Estes dois últimos totais são separados. Também estão contemplados carga por nota/produto, recepção, vencimentos, impróprios, contagens e divergências. Em vencimentos, impróprios e contagens, abra a área VALORES para visualizar o detalhamento. As planilhas mantêm valores numéricos.

Registros antigos são preservados. Motivos e referências não existentes no histórico aparecem como não informados; preços antigos não são inventados. O relatório identifica quando um registro antigo usa o cadastro atual.

## Instalação manual

O pacote completo é GDA-Atualizacao-v1.0.6.zip. O iniciador GDA-atualizar-v1.0.6.py confere o SHA256, extrai uma pasta nova gda-vps-v1.0.6 e executa scripts/update-current.py. Sem --apply, somente verifica; com --apply, atualiza a instalação oficial 1.0.5-vps.1.

A imagem é compilada com o aplicativo atual ligado. Depois, somente o app é pausado para um backup novo do banco oficial, cujo catálogo é conferido com pg_restore --list. O PostgreSQL, seu volume, o .env e os dados atuais não são substituídos. A ativação confere versão, contêiner/volume do banco, contas e contagens de registros, e grava recibo em backups/. O catálogo verificado não substitui um ensaio completo de restauração.

Em falha, o instalador tenta retornar à configuração/imagem anterior. Não restaura automaticamente um banco antigo. O backup e a cópia do Compose ficam em ~/gda-migracao/gda-vps-final-20261208/backups. A pausa varia conforme backup e inicialização; não há promessa de indisponibilidade zero.

## Validação

- TypeScript e build de produção.
- PostgreSQL 18 isolado gda_test: 49 testes aprovados e um teste opcional de backup real não executado, por não usar dados do cliente nesta validação.
- 32 testes Python, incluindo ordem build/backup/troca, preservação do banco e retorno da imagem anterior em falha.
- Playwright com dados artificiais: preços vinculados, devolução XML sem retorno, prioridade do valor XML, pesquisa do relatório, Excel com números e PDF; vencimentos/impróprios com valor de estoque real; regressão de XML sem EAN, carga, exclusão e leitor em caixas.

Os testes locais não comprovam a operação no servidor nem substituem a validação dos usuários após a instalação. A conexão GitHub/VPS ainda não foi ativada. Nenhuma notificação de projeto foi criada.
