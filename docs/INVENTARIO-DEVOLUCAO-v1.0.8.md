# GDA 1.0.8 — Inventário parcial e devolução

Preparado em 22/12/2026. Pacote completo e cumulativo, incluindo XML direto e correções da 1.0.7. A última versão confirmada na produção é 1.0.6-vps.1; este documento não confirma ativação no servidor.

## Inventário

Novo menu INVENTÁRIO. Escolha NORMAL, GDA ou IMPRÓPRIO, inicie uma contagem e leia/pesquise produtos por EAN, código ou nome. A unidade sugerida é a de estoque (CX); também é possível contar na unidade base. Enter no código apenas leva à quantidade: não registra uma caixa automaticamente. Leituras do mesmo produto são somadas. Zero deve ser informado explicitamente para registrar ausência física.

A comparação mostra somente produtos registrados na contagem. Finalizar a contagem não altera saldo. Depois, selecione os produtos contados e confirme AJUSTAR ESTOQUE com justificativa. O alvo vem das leituras persistidas, não de uma quantidade enviada pelo cliente.

O ajuste substitui o saldo atual do produto no estoque escolhido, somando todas as posições desse estoque. Exemplo: 20 CX existentes, 10 CX contadas, resultado 10 CX. Não é um acréscimo de 10 CX. Produtos não contados e os outros estoques permanecem preservados. Movimentos ocorridos entre a leitura e o ajuste são considerados no saldo atual a substituir; movimentos posteriores continuam normalmente. Organize a contagem física para evitar novas movimentações durante a conferência.

Cada produto pode ser aplicado uma vez por inventário. Repetição ou confirmação concorrente não repete a alteração. Uma nova correção, inclusive depois do ajuste, deve ser feita em novo inventário. Ajustes absolutos não podem ser editados/estornados pela manutenção genérica de movimentos.

A gravação de saldos, lotes, ajuste, movimentação e auditoria ocorre numa transação. Reduções consomem os lotes por FEFO; acréscimos geram lote sem palete/validade informados. O ajuste registra a diferença e o antes/depois; não apaga movimentos históricos. Saldos legados divergentes do total de lotes são reconciliados ao alvo da contagem, com registro da diferença física e contábil.

A conversão da leitura preserva o fator de embalagem de quando ela foi registrada. Alterar o cadastro depois não muda as unidades já contadas. A apresentação em caixas usa o fator atual.

Administradores e operadores podem contar/ajustar. Consulta pode visualizar/exportar. Os usuários restritos Estoque e Ualace passam a ter Leitor e Inventário; conferente continua no Leitor. A opção CONTAGEM foi retirada do Leitor. Contagens anteriores permanecem visíveis como histórico somente para consulta no novo menu; inicie uma nova para usar o ajuste parcial. Endpoints antigos não podem modificar inventários parciais novos.

Excel/PDF incluem somente produtos contados, estoque escolhido, quantidades, situação de aplicação e valores do cadastro atual. Produtos não contados não são zerados nem incluídos na comparação.

## Devolução e preços

Matheus esclareceu que o problema relatado foi no relatório de DEVOLUÇÃO, após cadastrar produto e valor. Não foi fornecida a nota/produto, preço e total esperado/exibido daquele caso real. Foram testados cenários artificiais de unidade, caixa, fração de caixa, valor zero, preço do XML e preço cadastrado posteriormente.

Corrigido artefato decimal do valor comercial por caixa: R$ 30,50 por caixa de 12 unidades podia aparecer internamente como 30,5000000004. O preço comercial do cadastro fica em centavos; a precisão fiscal do XML é preservada. Duas caixas nesse exemplo totalizam R$ 61,00.

Valores registrados no lançamento, inclusive zero, permanecem preservados. XML continua prioritário. Quando a devolução foi registrada sem nenhum preço, o relatório pode usar o cadastro atual, identificando CADASTRO ATUAL — SEM VALOR NO LANÇAMENTO. Isso não regrava o documento antigo. Alterar o cadastro não recalcula devoluções que já tinham preço registrado.

A tela e as exportações distinguem quantidade/unidade da nota, preço nessa unidade, preço por unidade base, preço por caixa, cálculo do item e total. Cálculo pelo cadastro utiliza quantidade base × preço base; o total fiscal do XML é preservado, inclusive seus arredondamentos. O valor do estoque atual continua separado do valor da devolução.

## Mudanças cumulativas da 1.0.7

A/B compartilham grade e validação da importação XML. A gera pendência e só efetiva depois da conferência. B efetiva imediatamente a quantidade revisada sem gerar tarefa para o leitor. Mantém vínculos, unidades/caixas, devolução por item, destinos, validade, lotes, palete, datas operacionais e proteções de duplicidade/concorrência. A correção de valor da carga evita converter duas vezes registros legados CX/CX. Detalhes em XML-DIRETO-VALORES-v1.0.7.md.

## Validação e aplicação

TypeScript, build, testes Node/PostgreSQL isolado gda_test, testes Python e Playwright. Casos incluem 20→10 nos três estoques, não contados preservados, zero, leitura fracionada, alterações de embalagem, saldo negativo/legado, falha transacional e reenvio concorrente, persistência, operador restrito e Excel/PDF. O skip opcional de dump real não foi executado: os testes usam dados artificiais.

O iniciador verifica ZIP/manifesto e executa scripts/update-current.py. Aceita produção saudável 1.0.6-vps.1 ou 1.0.7-vps.1; não é preciso instalar a 1.0.7 antes. Compila com o app ligado e pausa somente o app oficial para backup novo e troca. Preserva PostgreSQL, volume, usuários e .env. Em falha, tenta retornar à imagem/configuração anterior, sem restaurar banco antigo. O catálogo do dump é verificado; isso não substitui ensaio de restauração.

Não foi executado teste sobre dados do cliente, conexão SSH, publicação, push/PR ou envio de notificação. A ativação oficial depende da execução manual na VPS e conferência de /api/health.
