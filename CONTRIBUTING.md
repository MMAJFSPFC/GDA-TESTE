# Contribuindo com o GDA Estoque

## Fluxo combinado

1. Consulte a `main` e crie uma branch descritiva, como `matheus/filtro-produtos`.
2. Faça uma alteração com objetivo claro, preservando regras e trabalho de outros colaboradores.
3. Confira os arquivos e abra pull request para `main` usando o modelo do repositório.
4. Confira os testes do GitHub Actions e a alteração. Gabriel ou Matheus podem conduzir atualizações de rotina; não é obrigatório esperar Gabriel ficar disponível.
5. Ao incorporar na main, aguarde o CI dessa revisão. Depois da ativação inicial da conexão, a VPS busca a revisão aprovada e publica automaticamente com backup. CI aprovado e publicação concluída são estados diferentes; confira a revisão no servidor.

Para trabalhar só pelo navegador, consulte [Colaboração com Matheus](docs/COLABORACAO-MATHEUS.md).

## O que informar no pull request

- Problema, resultado esperado e passos para conferir.
- Telas/regras afetadas e exemplos exclusivamente fictícios.
- Testes executados e limitações conhecidas.
- Em mudanças de persistência: compatibilidade, migração e plano de recuperação antes da publicação.

## Validação

Node 24 e PostgreSQL isolado, com `PGDATABASE` terminando em `_test`. O CI usa dados artificiais e não precisa acessar a VPS.

```sh
npm ci
npm run lint
npm test
python3 -m unittest discover -s tests -p '*test.py'
npm run build
python3 scripts/check-repository.py
```

Alterações de estoque, XML, conversões, inventário, devoluções e permissões precisam de testes dos fluxos e de seus efeitos nos saldos/históricos. Alterar a interface não dispensa a validação no servidor.

## Arquivos e credenciais

Não envie dados reais, bancos, XMLs do cliente ou credenciais. Use `.env.example` como modelo, sem valores de produção. Confira `git status` e `git diff --cached` antes do commit. Incluir no `.gitignore` não remove um arquivo já versionado.

Se uma credencial real for enviada por engano, avise Gabriel em canal privado para revogação/rotação e tratamento do histórico. Não reproduza o valor em comentários, issues ou logs.

O acesso de colaborador com escrita permite enviar código e fazer merges, conforme as regras da branch. Não compartilhe a conta GitHub, a chave SSH de Gabriel ou acesso à KingHost. A autorização de Gabriel para a rotina automática permite a Matheus atualizar o produto sem uma nova aprovação pessoal em cada publicação.

Branches são recomendadas para conferir o diff e os testes antes da main. Um commit direto na main também aciona o fluxo, se as permissões do repositório permitirem. A rotina não autoriza apagar dados, restaurar banco antigo ou operar outros sistemas da VPS.
