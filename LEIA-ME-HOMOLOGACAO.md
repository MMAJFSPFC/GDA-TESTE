# GDA 1.0.4 — filtros e montagem de carga

Produção permanece na 1.0.3. A nova versão é instalada primeiro no projeto de teste existente gda-homolog-correcoes. Este pacote não contém atualizador da produção.

## Alterações

- Busca geral digitável e botão Pesquisar com indicação de carregamento e resultado.
- Botão Filtros completos abre popup com busca por nome/CNPJ e escolha de vários destinatários, números de NF separados por vírgula, chave de acesso, produto/código/EAN, período de importação, período de emissão, período de montagem, número de carga, placa, presença de placa, modalidade, situação, quantidade de notas e ordenação.
- Grupos diferentes combinam por E; opções marcadas dentro de uma lista combinam por OU. Se marcar destinatários, eles têm prioridade sobre o texto usado para procurar opções na lista.
- Os filtros afetam as notas disponíveis e as cargas montadas. É possível filtrar só uma dessas áreas. A pesquisa do histórico funciona mesmo sem qualquer nota disponível para nova montagem.
- Filtros aplicados aparecem como etiquetas removíveis. Limpar filtros volta à consulta completa. Períodos invertidos e quantidades contraditórias geram mensagem.
- A pesquisa mostra contagens e erros persistentes. O popup fecha por Fechar, Cancelar, Esc ou clique no fundo.
- Notas já vinculadas não são disponibilizadas para outra carga. A montagem continua exigindo seleção de notas livres; as cargas existentes têm detalhes e relatórios. Uma nota já baixada, porém sem carga, mantém a baixa anterior ao ser agrupada.
- Ao filtrar uma carga por destinatário/NF/produto, a linha mostra as notas correspondentes. Detalhes e PDF/Excel continuam mostrando a carga inteira, com aviso na tela.

## Instalar na cópia de teste existente

O preparador externo GDA-preparar-v1.0.4.py verifica o ZIP e pode instalar com --apply. Alternativamente, já extraído, dentro desta pasta:

```bash
python3 scripts/install-homolog.py
python3 scripts/install-homolog.py --apply
```

O instalador aceita homologação na 1.0.3, faz backup do banco de teste, constrói imagem 1.0.4 e substitui somente o app do projeto gda-homolog-correcoes. Registra no recibo o ID REAL retornado por docker inspect. Não importa/restaura banco nem usa o hash de configuração do log de build como ID de imagem. Em falha de ativação, repõe a imagem anterior da homologação sem restaurar banco.

Ao terminar, ele imprime o túnel atualizado. No PowerShell do Windows, mantenha esse túnel aberto e acesse http://127.0.0.1:18476. Use Ctrl+F5 para atualizar as telas. A produção continua em https://gdaestoque.duckdns.org.

## Validação na homologação

1. Com notas livres ou somente cargas antigas, abra Filtros completos, digite um nome/CNPJ e aplique. A lista de cargas montadas deve mudar e a pesquisa deve informar a quantidade encontrada.
2. Combine destinatários, datas de importação e emissão, NF e situação. Confira os filtros na tela e remova uma etiqueta. Verifique Limpar filtros.
3. Procure número de carga, placa ou produto. Confira Detalhes e relatórios com todas as notas da carga.
4. Se houver notas livres, selecione-as, monte carga com número obrigatório e placa opcional. Valide a conferência e a saída direta conforme o fluxo já existente. Montagem não deve liberar notas que já tenham carga.
5. Feche o popup por Fechar e Esc; confirme que consegue digitar e clicar novamente. Confira também em tela pequena.

Os filtros e a consulta do histórico não alteram estoque. Não houve mudança nos handlers de importação, baixa, FEFO, leitor, resolução ou armazenamento. Não restaurar a base de teste sobre produção. A promoção oficial da mesma imagem será outra etapa, depois da validação desta tela na VPS.
