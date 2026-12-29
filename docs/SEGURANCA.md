# Segurança do GDA Estoque — 1.0.9

Revisão de 26/12/2026 sobre o código oficial `f551712eefbcf5d98202c36d42fbacb8213c9723`. Esta versão não altera o esquema do banco, os saldos, os usuários existentes ou suas senhas durante a publicação.

## Correções

- A exclusão permanente de notas usa identidade reservada e perfil ativo de administrador, nunca um nome de exibição editável. Alterar o nome para Admin/Alexandre não concede acesso.
- Administradores comuns continuam com suas operações de rotina, mas não podem redefinir/alterar as contas responsáveis nem exportar/importar backups administrativos. Isso impede contornar a autorização da exclusão por troca de senha ou restauração de usuários.
- Redefinir a senha ou desativar uma conta revoga suas sessões na mesma transação. Trocar a própria senha preserva somente a sessão atual. É obrigatório manter ao menos um administrador responsável ativo.
- Senhas novas têm entre 12 e 128 caracteres. Senhas existentes continuam válidas; a atualização não troca senhas nem desconecta usuários em massa.
- Login limita tentativas por IP e por combinação de IP/identificador, retornando 429 e tempo para nova tentativa. O limite é local ao processo, para a instalação atual com uma instância; reiniciar o app limpa os contadores. Muitas pessoas atrás do mesmo IP compartilham o limite global de 100 tentativas em 15 minutos.
- Cookies malformados, sessões com validade inválida, perfis desconhecidos e usuários inativos são rejeitados. Respostas de falhas internas não devolvem detalhes de SQL/caminhos.
- Autenticação aceita corpos de até 16 KB; o limite maior para XML é preservado. Cabeçalhos de segurança protegem o app publicado contra enquadramento externo e tipos de conteúdo ambíguos, preservando a câmera do leitor.
- Importação administrativa de backup valida a estrutura e grava tudo em uma transação; falha tardia não deixa restauração parcial. Exportação lê um snapshot consistente. Sessões não são exportadas nem aceitas na restauração.
- Operadores restritos Estoque/Ualace conseguem concluir o inventário pelo catálogo mínimo próprio. Isso não libera o cadastro geral de produtos ou a administração de usuários.
- Planilhas: limite de 5 MB e 10 mil linhas de dados; excesso é recusado, sem importar um arquivo silenciosamente cortado. A leitura permanece na primeira aba.

## Dependências e análise automática

O lockfile fixa SheetJS 0.20.3, obtido da distribuição oficial `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`, com hash de integridade. O pacote npm antigo 0.18.5 tinha avisos de prototype pollution e ReDoS. Os avisos revisados indicam correções em 0.19.3 e 0.20.2, respectivamente. Como o npm não publica essas versões corrigidas, scanners que usam intervalos abertos podem continuar exibindo os avisos para 0.20.3. Conserve essa análise e a origem oficial; não esconda o pacote nem suprima alertas novos automaticamente.

Referências primárias: [instalação oficial](https://docs.sheetjs.com/docs/getting-started/installation/nodejs/), [GHSA-4r6h-8v6p-xvw6](https://github.com/advisories/GHSA-4r6h-8v6p-xvw6), [GHSA-5pgg-2g8v-p4x9](https://github.com/advisories/GHSA-5pgg-2g8v-p4x9).

As dependências transitivas de build glob/minimatch foram atualizadas por overrides explícitos para 15.0.14/11.0.27. Uma instalação limpa, compilação e testes funcionais são necessários ao trocar esses overrides. A cópia final do lockfile consultada no OSV tinha 25 dependências diretas e 584 transitivas avaliáveis sem avisos registrados. Sete entradas ficaram fora da avaliação automática por origem: o SheetJS e seis dependências incluídas em pacotes opcionais. Isso é uma lacuna de cobertura, não uma aprovação desses componentes.

Também foram consultados sinais de manutenção/proveniência. Publicador único e um indicador de artefatos binários no Vite são sinais para acompanhamento, sem demonstração de comprometimento. Metadados ausentes ou limitados por API não contam como aprovação. Uma consulta de avisos não audita o código interno de cada dependência nem os pacotes do sistema operacional da imagem.

## Verificação e limites

Os testes usam somente dados artificiais em PostgreSQL separado, com nome terminado em `_test`. A revisão inclui autenticação, autorização de rotas, sessões, transações de backup, importação/exportação, estoque e testes no navegador. A varredura estática é local, sem envio do código privado para análise remota. Testes aprovados não garantem ausência de falhas.

A alteração de `ops/nginx.conf.example` fixa Host no domínio configurado, mas o modelo não modifica o Nginx já instalado. Firewall, SSH, permissões de arquivos/chaves, papel do banco em produção, backups recuperáveis e vulnerabilidades da imagem real exigem verificação na VPS. Não execute testes destrutivos, restaurações ou contagens artificiais no sistema do cliente.

Na revisão inicial, `main` não exigia proteção de branch. Configure PR e CI obrigatório antes de merge e proteja `deploy-ready`, preservando a autonomia de Gabriel/Matheus para atualizações de rotina. O CI atual controla o fluxo normal, mas não é uma barreira contra alguém com permissão de escrita que tente contorná-lo. Não publique credenciais da VPS no GitHub.

## Publicação e recuperação

Use o fluxo GitHub documentado em [GITHUB-VPS.md](GITHUB-VPS.md): branch, PR, CI e main aprovada. O worker cria backup fresco e troca somente o app; banco, volumes e `.env` permanecem. Confirme versão e revisão em `/api/health`. O worker instalado como root na VPS não é substituído por commits em `ops/github`.

Em falha, preserve lançamentos novos. A recuperação de uma versão do app não autoriza restaurar banco antigo. Não use os atualizadores manuais históricos de versões anteriores para publicar esta revisão.

As ferramentas de revisão habilitadas na conta podem orientar outros projetos aqui quando pertinentes. Elas não são instaladas automaticamente na VPS, no computador do colaborador ou no Google AI Studio. As regras deste repositório ajudam a manter o mesmo cuidado com ferramentas diferentes.
