# GDA Estoque

Aplicação de estoque em produção, separada de Girassol/Rotevia. Snapshot importado: GDA 1.0.8-vps.1. Confira o estado real da VPS antes de planejar uma publicação.

- Preserve regras de estoque, FEFO, conversões de caixas/unidades, conferência, destinatários, reservas, devoluções, inventário, usuários e auditoria.
- O XML mantém quantidade/unidade/data de emissão originais. Datas operacionais usam America/Sao_Paulo.
- Saída com conferência só baixa depois da conferência; XML direto e manual baixam na confirmação. Remontar uma nota já baixada não deve gerar segunda baixa.
- Excluir montagem de carga libera as notas e arquiva os vínculos na auditoria, sem estornar estoque.
- No inventário, ajuste apenas produtos contados do estoque escolhido, com a quantidade absoluta confirmada. Não faça ajustes fictícios na produção.
- Não envie .env, bancos, dumps, notas/XMLs reais, senhas, tokens ou chaves para o GitHub.
- Testes PostgreSQL exigem uma base cujo nome termine em _test. Nunca use o banco do cliente para testes.
- Validação: npm ci; npm run lint; npm test (PostgreSQL isolado); python3 -m unittest discover -s tests -p '*test.py'; npm run build.
- Trabalhe em branch e abra pull request para main. Preserve alterações de colaboradores e não force pushes na main.
- Gabriel autorizou preparar a publicação autônoma para ele e Matheus. Na main, o CI aprovado escreve deploy-ready; depois da ativação inicial do worker na VPS, as revisões aprovadas são publicadas sem exigir nova aprovação pessoal de Gabriel a cada atualização de rotina.
- Branches de trabalho e pull requests não publicam. Não escreva deploy-ready manualmente e não contorne testes com force push.
- A ativação inicial exige ambiente oficial confirmado, backup verificado e conferência da instalação. Não considere a conexão ativa apenas porque o código do worker está no repositório.
- A autorização da rotina não cobre apagar/restaurar bancos, migrações destrutivas, alterar outros projetos ou executar operações administrativas avulsas. Mudanças de persistência exigem compatibilidade, validação isolada e recuperação planejada.
- O CI não recebe credenciais da VPS ou do banco. A chave privada de leitura fica apenas no servidor; somente a chave pública é cadastrada no GitHub.
- Banco oficial, volumes e .env permanecem na VPS. Não execute down -v, não recrie postgres e não restaure dados de teste sobre produção.
- Em falha, preserve lançamentos novos. Nunca restaure banco automaticamente para corrigir falha de imagem/código.
- O worker é instalado como cópia root; editar ops/github no GitHub não substitui essa cópia. Atualizá-lo exige pausa e nova preparação pelo administrador. Matheus não precisa de acesso root/SSH para atualizações do produto pelo GitHub.
- Informe os testes executados e suas limitações. Não prometa ausência de falhas.
- Não crie notificações, lembretes ou monitores de projetos para Gabriel.

## Segurança da versão 1.0.9

- A identidade dos administradores responsáveis é o e-mail reservado, acompanhado de perfil admin e conta ativa; o nome de exibição nunca concede permissões. Preserve as regras compartilhadas em shared/adminPolicy.ts.
- Exclusão permanente de NF e exportação/importação administrativa de backup exigem administrador responsável. Administradores comuns não alteram/resetam contas responsáveis nem cadastram seu e-mail reservado.
- Senhas novas devem ter entre 12 e 128 caracteres. Não invalide senhas antigas durante uma atualização. Redefinição administrativa/desativação revoga sessões; troca própria mantém apenas a sessão atual.
- Preserve o limite de tentativas de login, validação de sessão, limite de corpo das rotas de autenticação e mensagens genéricas de erro interno.
- Restauração administrativa deve validar e gravar em uma única transação; nunca reintroduza commits parciais. Preserve ao menos um administrador responsável ativo.
- Operadores restritos usam /api/inventory/catalog para o inventário; isso não autoriza acesso ao cadastro geral de produtos nem à gestão de usuários.
- Planilhas importadas têm limite de tamanho/linhas e o processamento rejeita excesso, sem truncar silenciosamente. SheetJS usa o pacote oficial com integridade fixada no lockfile. Consulte docs/SEGURANCA.md antes de substituir dependências ou suprimir alertas.
- Ferramentas de análise disponíveis nesta conta não são instaladas automaticamente no AI Studio ou na VPS. CI e testes são obrigatórios mesmo quando uma ferramenta não está disponível.
