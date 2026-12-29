#!/usr/bin/env python3
"""Root-owned VPS worker: fetch only the CI-approved ref; keep the official database."""
from pathlib import Path, PurePosixPath
from datetime import datetime, timezone
import fcntl
import hashlib
import io
import json
import os
import re
import shutil
import shlex
import signal
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

STATE = Path('/var/lib/gda-github')
PROJECT = 'gda-vps-final-20261208'
APP, DB = PROJECT+'-app-1', PROJECT+'-postgres-1'
MAX_ARCHIVE = 64*1024*1024

def run(*args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, timeout=kwargs.pop('timeout', 1200), **kwargs)

def docker(*args, **kwargs):
    return run('docker', *args, **kwargs)

def inspect(name):
    return json.loads(docker('inspect', name, capture_output=True, text=True).stdout)[0]

def atomic_json(path, obj):
    atomic_text(path, json.dumps(obj, ensure_ascii=False, indent=2)+'\n')

def atomic_text(path, text, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.'+path.name, dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(text); f.flush(); os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)

def environment(info):
    return dict(s.split('=',1) for s in info['Config'].get('Env',[]) if '=' in s)

def volumes(info):
    return {v['Name'] for v in info['Mounts'] if v['Type']=='volume'}

def validate_resources(app, db):
    for c in (app,db):
        if c['Config'].get('Labels',{}).get('com.docker.compose.project')!=PROJECT:
            raise RuntimeError('Projeto oficial inesperado. Nada será atualizado.')
    if volumes(db)!={PROJECT+'_postgres_data'}:
        raise RuntimeError('Volume PostgreSQL oficial inesperado.')
    env=environment(app)
    if any(env.get(k)!=v for k,v in {'PGHOST':'postgres','PGDATABASE':'gda','PGUSER':'gda_app'}.items()) or env.get('DATABASE_URL'):
        raise RuntimeError('Destino PostgreSQL inesperado.')
    ports=app['HostConfig'].get('PortBindings',{}).get('3000/tcp',[])
    if not any(p.get('HostIp')=='127.0.0.1' and p.get('HostPort')=='18475' for p in ports):
        raise RuntimeError('Porta oficial inesperada.')

def health():
    with urllib.request.urlopen('http://127.0.0.1:18475/api/health', timeout=10) as r:
        return json.load(r)

def patch_compose(text, image, source):
    lines=text.splitlines(keepends=True)
    starts=[i for i,line in enumerate(lines) if re.fullmatch(r'  app:\s*\n?',line)]
    if len(starts)!=1: raise RuntimeError('Seção app inesperada no Compose.')
    start=starts[0]+1
    end=next((i for i in range(start,len(lines)) if re.match(r'^(?:\S|  [^\s#])',lines[i])),len(lines))
    images=[i for i in range(start,end) if re.match(r'^    image:',lines[i])]
    contexts=[i for i in range(start,end) if re.match(r'^      context:',lines[i])]
    if len(images)!=1 or len(contexts)!=1: raise RuntimeError('Imagem/contexto inesperados.')
    lines[images[0]]='    image: '+json.dumps(image)+'\n'
    lines[contexts[0]]='      context: '+json.dumps(str(source))+'\n'
    return ''.join(lines)

def safe_extract(raw, dest):
    if len(raw)>MAX_ARCHIVE: raise RuntimeError('Pacote Git excedeu 64 MiB.')
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as archive:
        members=archive.getmembers(); total=0; seen=set()
        for m in members:
            p=PurePosixPath(m.name)
            if not p.parts or p.is_absolute() or '..' in p.parts or '\\' in m.name or not (m.isfile() or m.isdir()):
                raise RuntimeError('Caminho ou tipo de arquivo não permitido no Git: '+m.name)
            if m.name in seen: raise RuntimeError('Arquivo repetido no Git: '+m.name)
            seen.add(m.name)
            if '.git' in p.parts or 'node_modules' in p.parts or 'backups' in p.parts or 'imports' in p.parts or (p.name.startswith('.env') and p.name!='.env.example') or p.suffix in {'.dump','.db','.sqlite','.pem','.key'}:
                raise RuntimeError('Arquivo de dados/segredo não permitido: '+m.name)
            total+=m.size
            if total>MAX_ARCHIVE: raise RuntimeError('Pacote expandido excedeu o limite.')
        dest.mkdir(mode=0o700, parents=True, exist_ok=False)
        for m in members:
            target=dest/m.name
            if m.isdir(): target.mkdir(parents=True,exist_ok=True);continue
            target.parent.mkdir(parents=True,exist_ok=True)
            with archive.extractfile(m) as inp, target.open('xb') as out: shutil.copyfileobj(inp,out)
            target.chmod(0o755 if m.mode&0o111 else 0o644)

def git_env():
    env=os.environ.copy()
    env['GIT_SSH_COMMAND']=shlex.join(['ssh','-i',str(STATE/'id_ed25519'),'-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile='+str(STATE/'known_hosts'),'-o','ConnectTimeout=15'])
    env['GIT_TERMINAL_PROMPT']='0'
    return env

def approved_commit(config):
    repo=config['repository']
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+',repo): raise RuntimeError('Nome de repositório inválido.')
    mirror=STATE/'repository.git'
    if not mirror.exists(): run('git','init','--bare',mirror,capture_output=True)
    remote=f'git@github.com:{repo}.git'
    env=git_env()
    run('git','-C',mirror,'fetch','--no-tags',remote,'+refs/heads/main:refs/remotes/origin/main','+refs/heads/deploy-ready:refs/remotes/origin/deploy-ready',env=env,capture_output=True,timeout=90)
    sha=run('git','-C',mirror,'rev-parse','refs/remotes/origin/deploy-ready',capture_output=True,text=True).stdout.strip()
    if not re.fullmatch('[a-f0-9]{40}',sha): raise RuntimeError('Revisão Git inválida.')
    run('git','-C',mirror,'merge-base','--is-ancestor',sha,'refs/remotes/origin/main',capture_output=True)
    return mirror,sha

def snapshot():
    sql="SELECT json_build_object('users',COALESCE((SELECT json_object_agg(doc_id,md5(data::text)) FROM gda_documents WHERE collection='users'),'{}'::json),'counts',COALESCE((SELECT json_object_agg(collection,n) FROM (SELECT collection,count(*) n FROM gda_documents GROUP BY collection) c),'{}'::json));"
    return json.loads(docker('exec',DB,'psql','-X','-At','-v','ON_ERROR_STOP=1','-U','gda_admin','-d','gda','-c',sql,capture_output=True,text=True).stdout)

def backup(path):
    partial=path.with_suffix('.dump.partial')
    fd=os.open(partial,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'wb') as f: docker('exec',DB,'pg_dump','-U','gda_admin','-d','gda','-Fc',stdout=f)
    if partial.stat().st_size<100: raise RuntimeError('Backup incompleto.')
    with partial.open('rb') as f: docker('exec','-i',DB,'pg_restore','--list',stdin=f,stdout=subprocess.DEVNULL)
    partial.rename(path)
    with path.open('rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()

def verify_users(before,after):
    if not before['users'] or any(after['users'].get(k)!=v for k,v in before['users'].items()):
        raise RuntimeError('Uma conta mudou durante a publicação. Confira o recibo; não restaure um banco antigo.')

def deploy(config, mirror, sha):
    root=Path(config['production_root']).resolve()
    if root.name!=PROJECT or not (root/'ops/.env').is_file(): raise RuntimeError('Instalação oficial não encontrada.')
    cfg=root/'ops/compose.yaml'
    def compose(*args,**kwargs):return docker('compose','--project-name',PROJECT,'--env-file',root/'ops/.env','-f',cfg,*args,**kwargs)
    previous,db=inspect(APP),inspect(DB);validate_resources(previous,db)
    old_health=health()
    if not old_health.get('ok') or old_health.get('database')!='postgresql': raise RuntimeError('Produção não está saudável antes da troca.')
    if old_health.get('revision')==sha:
        atomic_json(STATE/'last-success.json',{'sha':sha,'health':old_health});return
    if shutil.disk_usage(root).free<3*1024**3: raise RuntimeError('Menos de 3 GiB livres. Publicação cancelada antes de parar o app.')
    config_before=json.loads(compose('config','--format','json',capture_output=True,text=True).stdout)
    image_before=config_before['services']['app']['image']
    if inspect(image_before)['Id']!=previous['Image']: raise RuntimeError('Compose e app apontam para imagens diferentes.')
    raw=run('git','-C',mirror,'archive','--format=tar',sha,capture_output=True).stdout
    release=STATE/'releases'/sha
    if release.exists(): shutil.rmtree(release)
    safe_extract(raw,release)
    package=json.loads((release/'package.json').read_text());version=package['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+-vps\.\d+',version):raise RuntimeError('Versão do pacote inválida.')
    current_version=str(old_health.get('version',''))
    if not re.fullmatch(r'\d+\.\d+\.\d+-vps\.\d+',current_version):raise RuntimeError('Versão atual não identificada. Confira antes de publicar.')
    version_key=lambda value:tuple(int(n) for n in re.findall(r'\d+',value))
    if version_key(version)<version_key(current_version):raise RuntimeError('Publicação automática não permite regressar para um número de versão anterior.')
    for name in ('Dockerfile','server.ts','package-lock.json'):
        if not (release/name).is_file():raise RuntimeError('Arquivo essencial ausente: '+name)
    image=PROJECT+'-app:git-'+sha[:12]
    print('Construindo a revisão '+sha[:12]+'; aplicação oficial permanece ligada.',flush=True)
    docker('build','--build-arg','GDA_REVISION='+sha,'--label','org.opencontainers.image.revision='+sha,'-t',image,release)
    expected=inspect(image)['Id']
    if shutil.disk_usage(root).free<1024**3: raise RuntimeError('Espaço insuficiente para o backup após o build.')
    original=cfg.read_text();patched=patch_compose(original,image,release)
    stamp=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    folder=root/'backups';folder.mkdir(mode=0o700,exist_ok=True)
    dump=folder/f'gda-antes-git-{sha[:12]}-{stamp}.dump'
    receipt_path=folder/f'github-{sha[:12]}-{stamp}.json'
    saved=folder/f'compose-antes-git-{sha[:12]}-{stamp}.yaml'
    atomic_text(saved,original)
    receipt={'sha':sha,'repository':config['repository'],'version':version,'previous_image':previous['Image'],'image':expected,'backup':str(dump),'previous_compose':str(saved),'database_restored':False,'status':'preparando'}
    atomic_json(receipt_path,receipt)
    touched=False
    try:
        touched=True
        print('Pausando somente o app para backup atualizado da base oficial.',flush=True)
        compose('stop','app')
        before=snapshot();receipt['counts_before']=before['counts']
        receipt['backup_sha256']=backup(dump);receipt['status']='backup_verificado';atomic_json(receipt_path,receipt)
        atomic_text(cfg,patched,cfg.stat().st_mode&0o777)
        compose('config','--quiet')
        compose('up','-d','--no-deps','--no-build','--pull','never','--wait','--wait-timeout','120','app')
        after,after_db=inspect(APP),inspect(DB);validate_resources(after,after_db)
        if after['Image']!=expected or after_db['Id']!=db['Id'] or volumes(after_db)!=volumes(db): raise RuntimeError('Imagem/banco/volume mudou inesperadamente.')
        oldenv,newenv=environment(previous),environment(after)
        oldenv.pop('GDA_REVISION',None);newenv.pop('GDA_REVISION',None)
        if oldenv!=newenv:raise RuntimeError('Ambiente da aplicação mudou além da revisão Git.')
        updated=json.loads(compose('config','--format','json',capture_output=True,text=True).stdout)
        if updated['services']['postgres']!=config_before['services']['postgres']:raise RuntimeError('Configuração PostgreSQL foi alterada.')
        info=health()
        if not info.get('ok') or info.get('version')!=version or info.get('revision')!=sha:raise RuntimeError('Saúde/versão/revisão da nova imagem não conferem.')
        after_data=snapshot();verify_users(before,after_data)
        receipt.update(status='ativada',health=info,users_preserved=True,counts_after=after_data['counts'],production_database_container_preserved=True)
        atomic_json(receipt_path,receipt)
        atomic_json(STATE/'last-success.json',{'sha':sha,'health':info,'receipt':str(receipt_path)})
        (STATE/'last-failure.json').unlink(missing_ok=True)
        print('PUBLICAÇÃO CONCLUÍDA: '+version+' · '+sha[:12]+' · banco oficial preservado. Recibo: '+str(receipt_path),flush=True)
    except BaseException as error:
        receipt.update(status='falha',error=str(error));atomic_json(receipt_path,receipt)
        if touched:
            try:
                atomic_text(cfg,original,cfg.stat().st_mode&0o777)
                compose('up','-d','--no-deps','--no-build','--pull','never','--wait','--wait-timeout','120','app')
                restored=health()
                if not restored.get('ok') or inspect(APP)['Image']!=previous['Image']:raise RuntimeError('Retorno da imagem anterior não confirmado.')
                receipt.update(status='imagem_anterior_reposta',rollback_health=restored)
            except BaseException as rollback:
                receipt.update(status='verificar_manualmente',rollback_error=str(rollback))
            atomic_json(receipt_path,receipt)
        raise

def main(retry=False):
    if os.geteuid()!=0:raise RuntimeError('Execute pelo serviço de publicação ou com sudo.')
    config=json.loads((STATE/'config.json').read_text())
    if not config.get('enabled'):print('Publicação pausada.');return
    with (STATE/'deployment.lock').open('a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:print('Outra publicação já está em andamento.');return
        mirror,sha=approved_commit(config)
        for name in ('last-success.json','last-failure.json'):
            path=STATE/name
            if path.exists() and json.loads(path.read_text()).get('sha')==sha and not retry:return
        try:deploy(config,mirror,sha)
        except BaseException as error:
            atomic_json(STATE/'last-failure.json',{'sha':sha,'error':str(error),'at':datetime.now(timezone.utc).isoformat()});raise

if __name__=='__main__':
    def interrupted(*_):raise InterruptedError('Publicação interrompida; tentando repor apenas a aplicação.')
    for sig in (signal.SIGTERM,signal.SIGINT):signal.signal(sig,interrupted)
    try:
        if set(sys.argv[1:])-{'--retry'}:raise RuntimeError('Argumento inesperado.')
        main('--retry' in sys.argv)
    except Exception as exc:print('PUBLICAÇÃO INTERROMPIDA:',exc,file=sys.stderr);sys.exit(1)
