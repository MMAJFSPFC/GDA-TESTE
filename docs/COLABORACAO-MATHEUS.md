# Matheus: alterar o GDA pelo navegador

## Primeiro acesso

1. Use sua própria conta GitHub e aceite o convite de Gabriel para este repositório privado.
2. Abra o repositório e leia o README.
3. No seletor de branches, parta da `main` e crie uma branch para a tarefa, por exemplo `matheus/ajuste-relatorio`.

Não é necessário instalar VPS no Windows, configurar SSH, usar o console da KingHost ou instalar Docker Desktop para colaborar nesse fluxo.

## Editar pelo GitHub

Abra o arquivo, use a opção de editar e salve o commit na branch da tarefa. Para mudanças maiores, use o editor web do GitHub ou uma ferramenta de programação conectada à sua conta. Ao terminar, abra pull request para `main` e descreva a alteração.

## Usar o Google AI Studio

Se sua conta/ferramenta disponibilizar importação de repositórios privados, autorize sua própria conta GitHub e importe este projeto. Confira proprietário, repositório e branch antes de trabalhar.

Peça alterações pequenas e explique o comportamento esperado. Oriente a ferramenta a ler `AGENTS.md` e preservar API, PostgreSQL, permissões e regras de estoque. Não reconecte o produto ao Firebase ou crie outro backend para contornar um erro de preview.

Confira como sua ferramenta entrega os arquivos. Não presuma que importar também habilitou salvar de volta no GitHub: confirme o commit, a branch e o diff no repositório. Se precisar exportar, envie apenas os arquivos modificados à branch da tarefa, sem substituir o projeto por uma versão antiga.

## Prévia e login

O GDA tem interface, API e PostgreSQL. Mostrar uma tela no preview não comprova que API e banco estão configurados. O ambiente de prévia precisa de PostgreSQL separado e usuários fictícios; o repositório não distribui contas do cliente.

Se a ferramenta não fornecer esse ambiente, peça ajuda para preparar uma homologação. Não use o banco oficial nem copie o `.env` da VPS para contornar a configuração.

## Conferir e publicar uma atualização

Abra pull request para `main`, explicando a alteração, como conferir com exemplos fictícios e quais testes executou ou não conseguiu executar. Confira os testes e o diff antes de fazer merge. Gabriel autorizou sua autonomia nas atualizações de rotina; você não precisa esperar ele ficar disponível para conduzir esse fluxo.

Os resultados aparecem no GitHub Actions. **Depois da ativação inicial da conexão**, o commit da main que passou nos testes é liberado para a VPS. O servidor compila, faz backup novo e troca somente a aplicação. Há uma pausa breve na aplicação para backup e troca; o banco e seus volumes permanecem.

Branch de trabalho, pull request aberto ou alteração não exportada do AI Studio não atualizam o site. Testes reprovados não liberam a revisão. O resultado de CI confirma a liberação do código; a confirmação de publicação é a saúde da aplicação com a revisão esperada, conferida pelo administrador ou pelo procedimento de acompanhamento.

Se a publicação falhar, o worker tenta repor apenas a imagem/configuração anterior. Não restaure um dump para tentar resolver o problema. Guarde o commit e o erro e peça apoio para uma correção; não é necessário refazer a instalação ou migrar o banco.

## Como Gabriel concede acesso

Nas configurações do repositório privado, Gabriel convida a conta GitHub de Matheus como colaborador. Matheus precisa aceitar o convite. As opções exatas dependem do tipo de conta e das permissões disponíveis.

`CODEOWNERS` sugere Gabriel como revisor, mas não exige sua aprovação por si só. Se houver regras de branch, elas precisam permitir o fluxo autônomo de Matheus. Restrições técnicas dependem das configurações e do plano do GitHub.
