# GDA Estoque

Sistema web de gestão de estoque e operação de armazéns. Este repositório reúne o frontend, a API, os testes e os arquivos de operação do **GDA Estoque 1.0.9-vps.1**.

O GDA é um projeto próprio, separado do Girassol/Rotevia. O código pode ser trabalhado pelo navegador, sem instalar uma VPS, VS Code ou Docker Desktop no computador do colaborador.

## Funcionalidades

- Produtos, códigos EAN, preços, unidades e conversão entre caixas e unidades.
- Estoques Normal, GDA e Impróprio; posições, lotes, validades e seleção FEFO.
- Entradas e saídas manuais ou por NF-e XML, diretas ou com conferência.
- Leitor de código de barras, conferência e tratamento de divergências.
- Montagem de cargas, destinatários e vínculos com notas e movimentações.
- Devoluções com ou sem retorno físico e relatórios de valores.
- Inventário por estoque: ajuste apenas dos produtos contados, usando a quantidade absoluta informada.
- Usuários, permissões, auditoria, relatórios, exportações e interface PWA.

## Comece por aqui

| Objetivo | Guia |
| --- | --- |
| Alterar pelo navegador ou pelo AI Studio | [Colaboração com Matheus](docs/COLABORACAO-MATHEUS.md) |
| Criar uma branch, testar e enviar para revisão | [Contribuição](CONTRIBUTING.md) |
| Entender GitHub e produção | [GitHub e VPS](docs/GITHUB-VPS.md) |
| Consultar a origem desta importação | [Origem do código](docs/ORIGEM-DO-CODIGO.md) |
| Conferir os testes desta preparação | [Validação para GitHub](docs/VALIDACAO-GITHUB.md) |
| Consultar correções e regras de segurança | [Segurança](docs/SEGURANCA.md) |
| Trabalhar com um assistente de programação | [Instruções do projeto](AGENTS.md) |

## Fluxo de colaboração

1. Gabriel convida Matheus para o repositório privado. Cada um usa sua própria conta GitHub.
2. Matheus cria uma branch, altera pelo editor web ou por uma ferramenta como o Google AI Studio e salva os arquivos nessa branch.
3. Um pull request reúne as alterações para revisão. O GitHub Actions executa verificações, testes com banco artificial e build.
4. Gabriel ou Matheus conferem o resultado e incorporam a alteração na `main`. Matheus pode fazer atualizações de rotina sem depender da presença de Gabriel.
5. O CI da `main` marca somente uma revisão que passou nos testes. **Depois da ativação inicial da conexão na VPS**, o worker busca essa revisão, compila com a aplicação ligada, faz um backup novo e troca somente a aplicação.

**Após a ativação da conexão, um commit na `main` que passe nos testes pode atualizar o sistema real, inclusive quando feito pelo Matheus.** Branches de trabalho e pull requests não são publicados. Se os testes falharem, a revisão não é liberada. Importar o repositório no AI Studio sem salvar a alteração no GitHub não dispara publicação.

A conexão foi confirmada em 26/12/2026: o servidor respondeu com a revisão `f551712eefbcf5d98202c36d42fbacb8213c9723`. Confira a saúde e a revisão após cada publicação; este registro não comprova futuras atualizações. O CI não recebe a chave pessoal de Gabriel ou credenciais do banco. A VPS usa uma chave própria de leitura. Veja [ativação, acompanhamento e pausa](docs/GITHUB-VPS.md).

`CODEOWNERS` identifica Gabriel como revisor sugerido; sozinho não bloqueia merges. Se regras de branch forem configuradas, elas precisam permitir a autonomia de Matheus para atualizações de rotina, sem exigir obrigatoriamente a aprovação de Gabriel a cada merge.

## Tecnologias e estrutura

React 19, TypeScript, Vite, Tailwind CSS, Node.js 24, Express e PostgreSQL 18. A persistência usa documentos JSONB; esta versão não depende de Firebase/Firestore.

| Diretório | Conteúdo |
| --- | --- |
| `src/` | Interface, telas e componentes |
| `server/` | API, regras de negócio e persistência |
| `shared/` | Regras compartilhadas entre interface e servidor |
| `tests/` | Testes com dados artificiais |
| `scripts/` | Validação, manutenção e empacotamento |
| `ops/` | Modelos de infraestrutura e operação |
| `.github/` | CI, responsáveis e modelo de pull request |
| `docs/` | Guias de colaboração e histórico |

## Desenvolvimento e testes

Esta seção é para quem executa o projeto em um ambiente de desenvolvimento. Matheus pode usar o navegador sem instalar esses programas no Windows, desde que a ferramenta escolhida forneça o ambiente necessário.

São necessários Node.js 24 e PostgreSQL separado da produção. Instale as dependências:

```sh
npm ci
```

Crie um `.env` privado a partir de `.env.example` e configure o banco isolado. Para testes, seu nome precisa terminar em `_test`, por exemplo `gda_test`.

```sh
npm run lint
npm test
python3 -m unittest discover -s tests -p '*test.py'
npm run build
```

Com o banco de desenvolvimento preparado, inicie:

```sh
npm run dev
```

O endereço padrão é `http://localhost:3000`. A aplicação serve interface e API. `npm run preview` serve apenas o build do frontend e não substitui o servidor da aplicação.

O repositório **não inclui banco nem contas do cliente**. Os testes criam fixtures artificiais. Uma demonstração precisa de dados e usuários fictícios preparados separadamente; não existe senha de produção ou conta padrão distribuída aqui. Importar o código no AI Studio não cria, por si só, PostgreSQL ou um usuário para login.

## Dados e configurações

Não envie `.env`, chaves, senhas, tokens, bancos, dumps, notas/XMLs reais ou anexos de clientes. `.gitignore` e `scripts/check-repository.py` ajudam a detectar arquivos indevidos; revise os arquivos antes do commit.

Banco, usuários, sessões, volumes e configurações oficiais permanecem na VPS. Preserve saldos, históricos e permissões. Nunca use o banco de produção para testes nem substitua-o por uma cópia antiga.

## Histórico e limites

`ALTERACOES-v1.0.5.md`, `VALIDACAO*`, `LEIA-ME-HOMOLOGACAO.md` e os guias de versões são registros históricos, sem comprovar o estado atual da VPS. O manifesto SHA identifica os arquivos deste snapshot; novos commits exigem nova conferência antes da distribuição manual.

CI aprovado não comprova ausência de vulnerabilidades nem valida todos os fluxos reais. A revisão de segurança da versão 1.0.9 está descrita em [Segurança](docs/SEGURANCA.md), incluindo as limitações da checagem de dependências e da VPS. As cotas do GitHub Actions dependem do plano da conta.
