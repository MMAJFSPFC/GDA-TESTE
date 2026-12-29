# Publicação autônoma: GitHub → VPS

## Fluxo autorizado

Gabriel autorizou que Matheus também consiga atualizar o GDA quando ele não estiver disponível. O limite de publicação é a **main com CI aprovado**. Depois da ativação inicial da conexão:

1. Gabriel ou Matheus enviam uma alteração à main, diretamente ou por merge de pull request.
2. O GitHub verifica os arquivos, instala dependências, executa lint, testes com PostgreSQL artificial, testes de operação e build.
3. Se tudo passar e o commit ainda for a main atual, o job `publish` avança `deploy-ready`. Uma execução antiga não libera uma revisão que já foi substituída na main.
4. O worker root da VPS busca a referência aprovada usando uma chave de leitura. Ele verifica a instalação, compila com o app ligado, pausa somente o app para um backup novo e troca a imagem.
5. Ele confere imagem, versão, revisão Git, ambiente, container/volume do banco e usuários. Em falha, tenta repor a imagem/configuração anterior; não restaura banco automaticamente.

Branches de trabalho e pull requests não publicam. Se o CI falhar, a revisão não é liberada. Não altere `deploy-ready` manualmente. A presença do workflow no GitHub não comprova que o worker foi instalado ou ativado na VPS.

O Matheus usa sua conta GitHub com escrita no repositório. Não precisa da chave pessoal de Gabriel, do console da KingHost, de root ou de uma conta SSH na VPS. Regras de branch devem permitir sua autonomia nas atualizações de rotina.

## Ativação inicial pelo administrador

A ativação é feita uma vez por Gabriel, pelo PowerShell e pelo SSH já existente. Use o configurador autossuficiente `GDA-configurar-GitHub-v2.py`, distribuído a partir de `scripts/configure-github-vps.py`. Ele contém cópias verificadas do worker e do setup; não pede senha, chave privada ou .env no chat/GitHub.

No **PowerShell do Windows**, após baixar o arquivo:

```powershell
scp "$env:USERPROFILE\Downloads\GDA-configurar-GitHub-v2.py" "infinita:gda-migracao/"
ssh infinita
```

Dentro da **VPS, como infinitaadmin**, comece somente pela verificação:

```sh
sudo python3 "$HOME/gda-migracao/GDA-configurar-GitHub-v2.py" --check
```

Sem flag, o configurador também faz apenas essa verificação. Ele confere projeto, porta, volume, conexão saudável, espaço livre e catálogo do backup oficial mais recente, sem modificar arquivos de operação, habilitar serviço ou publicar. Conferir o catálogo não é um novo ensaio completo de restauração. Se faltar backup ou houver erro, pare e corrija a condição antes de preparar.

Confira também `automatic_publication_enabled`. Se já estiver ativo, não sobrescreva o worker; acompanhe o estado e planeje uma pausa antes de atualizá-lo. Antes de habilitar o novo workflow em main, confirme o estado do servidor para evitar acionar uma instalação antiga sem revisão.

### Preparar, sem publicar

```sh
sudo python3 "$HOME/gda-migracao/GDA-configurar-GitHub-v2.py" --prepare
```

Isso instala o worker protegido e gera uma chave de leitura na VPS. Não habilita o timer nem publica. No GitHub, abra **Settings → Deploy keys → Add deploy key**. Use o título `VPS GDA (somente leitura)`, cole somente a linha pública `ssh-ed25519 ...` impressa pelo configurador e deixe **Allow write access desmarcado**. A chave privada permanece apenas na VPS.

### Ativar após cadastrar a chave

Espere o CI da main concluir, inclusive o job que libera `deploy-ready`. Depois:

```sh
sudo python3 "$HOME/gda-migracao/GDA-configurar-GitHub-v2.py" --activate
```

O configurador confere novamente a instalação e o backup, verifica que os arquivos root instalados correspondem ao pacote e testa a leitura do repositório. Só então solicita a habilitação do timer. A primeira publicação pode levar alguns minutos e inclui backup novo; não prometa pausa zero. O timer tenta buscar revisões aprovadas aproximadamente a cada minuto.

## Confirmar a publicação real

```sh
sudo journalctl -u gda-github.service -n 60 --no-pager
curl --fail --silent --show-error https://gdaestoque.duckdns.org/api/health
```

O health precisa retornar `ok: true`, a versão esperada e `revision` igual ao commit aprovado. CI aprovado significa revisão liberada, não publicação já concluída. Recibos e backups ficam na pasta oficial `gda-vps-final-20261208/backups/`. Uma cópia externa dos backups é uma rotina separada.

O worker não tenta indefinidamente publicar o mesmo commit que falhou. Corrija e envie um novo commit. Uma tentativa manual do mesmo commit pelo administrador exige diagnóstico prévio; existe a opção `deploy.py --retry` na cópia root instalada.

## Pausar sem parar o site

```sh
sudo python3 /usr/local/lib/gda-github/setup.py --pause
```

Isso bloqueia novas publicações e desabilita o timer. Uma publicação já em andamento deve terminar antes de avaliar a versão ativa; não interrompa a troca ou o backup às cegas. O site permanece na imagem que estiver ativa.

## Recuperação e limites

Em falha de ativação, o worker tenta retornar somente à imagem/configuração anteriores. Restaurar um banco antigo pode apagar lançamentos novos e nunca é automático. Migrações destrutivas, exclusão/restauração de bancos e alterações de outros projetos não fazem parte desta autorização de rotina.

O worker recusa um pacote com número de versão inferior ao que está rodando. Um rollback deliberado é uma decisão administrativa compatível com o banco atual, fora da rotina automática. Ao alterar a versão, mantenha package.json, package-lock.json e a versão retornada no health coerentes.

O worker instalado é uma cópia root. Alterar `ops/github` no repositório não substitui essa cópia. Atualizações do worker exigem pausa, revisão e nova preparação pelo administrador; alterações comuns do produto seguem o fluxo autônomo.
