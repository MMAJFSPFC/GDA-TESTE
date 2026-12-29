#!/usr/bin/env python3
"""Atualiza somente o app oficial; compila antes da pausa, cria backup novo e mantém o banco atual."""
from pathlib import Path
from datetime import datetime, timezone
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request

VERSION='1.0.8-vps.1'
EXPECTED_IMAGE=None
PROJECT='gda-vps-final-20261208'
ROOT=Path.home()/'gda-migracao'/PROJECT
SOURCE=Path(__file__).resolve().parents[1]
CFG=ROOT/'ops/compose.yaml'
APP=PROJECT+'-app-1'
DB=PROJECT+'-postgres-1'
NEW_TAG=PROJECT+'-app:'+VERSION

def docker(*args,**kwargs):
    return subprocess.run(['sudo','docker',*map(str,args)],check=True,**kwargs)

def compose(*args,**kwargs):
    return docker('compose','--project-name',PROJECT,'--env-file',ROOT/'ops/.env','-f',CFG,*args,**kwargs)

def inspect(name):
    return json.loads(docker('inspect',name,capture_output=True,text=True).stdout)[0]

def image_id(ref):
    return json.loads(docker('image','inspect',ref,capture_output=True,text=True).stdout)[0]['Id']

def volumes(info):
    return {m['Name'] for m in info['Mounts'] if m['Type']=='volume'}

def environment(info):
    return dict(line.split('=',1) for line in info['Config'].get('Env',[]) if '=' in line)

def project(info):
    return info['Config'].get('Labels',{}).get('com.docker.compose.project')

def validate_resources(app,db):
    if project(app)!=PROJECT or project(db)!=PROJECT:
        raise RuntimeError('Rótulos da instalação oficial inesperados.')
    if not app['State'].get('Running') or not db['State'].get('Running'):
        raise RuntimeError('Aplicação ou PostgreSQL oficial não está em execução.')
    if volumes(db)!={PROJECT+'_postgres_data'}:
        raise RuntimeError('Volume oficial inesperado. Não alterei a instalação.')
    env=environment(app)
    if any(env.get(k)!=v for k,v in {'PGHOST':'postgres','PGDATABASE':'gda','PGUSER':'gda_app'}.items()) or env.get('DATABASE_URL'):
        raise RuntimeError('Configuração do destino PostgreSQL inesperada.')
    bindings=app['HostConfig'].get('PortBindings',{}).get('3000/tcp',[])
    if not any(b.get('HostIp')=='127.0.0.1' and b.get('HostPort')=='18475' for b in bindings):
        raise RuntimeError('Porta oficial inesperada.')


def health(url='http://127.0.0.1:18475/api/health'):
    with urllib.request.urlopen(url,timeout=10) as response:
        return json.load(response)

def verify_source():
    manifest=json.loads((SOURCE/'MANIFEST-SHA256.json').read_text())
    for name,expected in manifest.items():
        path=SOURCE/name
        if not path.resolve().is_relative_to(SOURCE.resolve()) or not path.is_file() or path.is_symlink():
            raise RuntimeError('Caminho inesperado no código da versão 1.0.8: '+name)
        with path.open('rb') as f:
            if hashlib.file_digest(f,'sha256').hexdigest()!=expected:
                raise RuntimeError('Código modificado desde o pacote: '+name)

def patch_compose(text,image,source):
    lines=text.splitlines(keepends=True)
    starts=[i for i,line in enumerate(lines) if re.fullmatch(r'  app:\s*\n?',line)]
    if len(starts)!=1:
        raise RuntimeError('Seção app inesperada no Compose.')
    start=starts[0]+1
    end=next((i for i in range(start,len(lines)) if re.match(r'^(?:\S|  [^\s#])',lines[i])),len(lines))
    images=[i for i in range(start,end) if re.match(r'^    image:',lines[i])]
    contexts=[i for i in range(start,end) if re.match(r'^      context:',lines[i])]
    if len(images)!=1 or len(contexts)!=1:
        raise RuntimeError('Imagem/contexto do app inesperados no Compose.')
    lines[images[0]]='    image: '+json.dumps(image)+'\n'
    lines[contexts[0]]='      context: '+json.dumps(str(source))+'\n'
    return ''.join(lines)

def private(path,text):
    with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w') as f:
        f.write(text)

def atomic_config(text):
    temp=CFG.with_name('compose.yaml.gda-1.0.8-'+str(os.getpid())+'.tmp')
    try:
        private(temp,text)
        os.chmod(temp,CFG.stat().st_mode&0o777)
        os.replace(temp,CFG)
    finally:
        if temp.exists():temp.unlink()

def snapshot():
    sql="""SELECT json_build_object(
      'users',COALESCE((SELECT json_object_agg(doc_id,md5(data::text)) FROM gda_documents WHERE collection='users'),'{}'::json),
      'counts',COALESCE((SELECT json_object_agg(collection,n) FROM (SELECT collection,count(*) AS n FROM gda_documents GROUP BY collection) AS c),'{}'::json));"""
    return json.loads(docker('exec',DB,'psql','-X','-At','-v','ON_ERROR_STOP=1','-U','gda_admin','-d','gda','-c',sql,capture_output=True,text=True).stdout)

def verify_users(before,after):
    if not before['users'] or any(after['users'].get(uid)!=value for uid,value in before['users'].items()):
        raise RuntimeError('Uma conta de usuário mudou durante a ativação. Confira o estado; não restaure um dump antigo.')

def backup(path):
    partial=path.with_suffix('.dump.partial')
    with os.fdopen(os.open(partial,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'wb') as output:
        docker('exec',DB,'pg_dump','-U','gda_admin','-d','gda','-Fc',stdout=output)
    if partial.stat().st_size<100:
        raise RuntimeError('Backup vazio/incompleto. Aplicação não será atualizada.')
    with partial.open('rb') as f:
        docker('exec','-i',DB,'pg_restore','--list',stdin=f,stdout=subprocess.DEVNULL)
    partial.rename(path)
    with path.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()


def main(apply=False):
    global EXPECTED_IMAGE
    if not CFG.is_file() or not (ROOT/'ops/.env').is_file():
        raise RuntimeError('Instalação oficial não encontrada.')
    before_app,before_db=(inspect(n) for n in (APP,DB))
    validate_resources(before_app,before_db)
    current=health()
    if current.get('ok') and current.get('version')==VERSION:
        print('A versão 1.0.8 já está ativa. Nenhuma reinstalação executada.');return
    if not current.get('ok') or current.get('database')!='postgresql' or current.get('version') not in ('1.0.6-vps.1','1.0.7-vps.1'):
        raise RuntimeError('Saúde/versão da produção inesperadas antes da troca.')
    previous_version=current['version']
    verify_source()
    config=json.loads(compose('config','--format','json',capture_output=True,text=True).stdout)
    if image_id(config['services']['app']['image'])!=before_app['Image']:
        raise RuntimeError('O Compose e o app oficial estão apontando para imagens diferentes.')
    original=CFG.read_text();patched=patch_compose(original,NEW_TAG,SOURCE)
    if shutil.disk_usage(ROOT).free<2*1024**3:
        raise RuntimeError('Menos de 2 GiB disponíveis para o backup.')
    print('Conferido: pacote 1.0.8 íntegro e instalação oficial '+previous_version+' saudável.',flush=True)
    print('Será compilado com o sistema ligado. A pausa será somente para backup e troca do app.',flush=True)
    if not apply:
        print('Para ativar na produção: python3 '+str(SOURCE/'scripts/update-current.py')+' --apply');return
    docker('build','--tag',NEW_TAG,SOURCE)
    EXPECTED_IMAGE=image_id(NEW_TAG)
    current_app,current_db=inspect(APP),inspect(DB)
    if current_app['Id']!=before_app['Id'] or current_db['Id']!=before_db['Id'] or CFG.read_text()!=original:
        raise RuntimeError('A instalação oficial mudou durante a compilação. Pare e confira o estado.')
    stamp=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    folder=ROOT/'backups';folder.mkdir(mode=0o700,exist_ok=True)
    saved=folder/f'compose-antes-1.0.8-{stamp}.yaml'
    private(saved,original)
    recovery=PROJECT+'-app:recuperacao-'+stamp
    docker('image','tag',before_app['Image'],recovery)
    docker('image','tag',EXPECTED_IMAGE,NEW_TAG)
    dump=folder/f'gda-antes-1.0.8-{stamp}.dump'
    receipt_path=folder/f'ativacao-1.0.8-{stamp}.json'
    receipt={'version':VERSION,'project':PROJECT,'previous_image':before_app['Image'],'image':EXPECTED_IMAGE,'new_tag':NEW_TAG,'recovery_tag':recovery,'previous_compose':str(saved),'backup':str(dump),'status':'preparando','database_restored':False,'activation_requested_via_cli':True}
    private(receipt_path,json.dumps(receipt,indent=2)+'\n')
    def save_receipt():
        with receipt_path.open('w') as f:json.dump(receipt,f,indent=2);f.write('\n')
    try:
        print('Pausando SOMENTE o app oficial para criar o backup atualizado...',flush=True)
        compose('stop','app')
        before=snapshot()
        receipt['backup_sha256']=backup(dump)
        receipt['counts_before']=before['counts']
        receipt['backup_bytes']=dump.stat().st_size
        receipt['status']='backup_verificado';save_receipt()
        # No DB service is recreated; the application keeps the production env/volumes.
        atomic_config(patched)
        compose('config','--quiet')
        compose('up','-d','--no-deps','--no-build','--pull','never','--wait','--wait-timeout','120','app')
        after_app,after_db=inspect(APP),inspect(DB)
        if after_app['Image']!=EXPECTED_IMAGE or after_db['Id']!=before_db['Id'] or volumes(after_db)!=volumes(before_db):
            raise RuntimeError('Imagem/banco/volume após ativação não conferem.')
        validate_resources(after_app,after_db)
        before_env=environment(before_app);after_env=environment(after_app)
        for key in ('GDA_REVISION','NODE_VERSION','YARN_VERSION','PATH'):
            before_env.pop(key,None);after_env.pop(key,None)
        if after_env!=before_env:
            raise RuntimeError('O ambiente da aplicação mudou além da imagem. Confira a configuração.')
        latest=health()
        if not latest.get('ok') or latest.get('version')!=VERSION:
            raise RuntimeError('Saúde local da versão nova não confirmada.')
        after=snapshot();verify_users(before,after)
        if any(after['counts'].get(k,0)<n for k,n in before['counts'].items()):
            raise RuntimeError('Uma coleção perdeu registros na ativação. Preserve o banco e confira o recibo.')
        receipt.update(status='ativada',health=latest,users_preserved=True,users_count=len(after['users']),counts_after=after['counts'],production_database_container_preserved=True)
        try:
            public=health('https://gdaestoque.duckdns.org/api/health')
            receipt['public_health']=public
            receipt['public_verified']=bool(public.get('ok') and public.get('version')==VERSION)
        except Exception:
            receipt['public_verified']=False
        save_receipt()
    except BaseException as error:
        receipt['status']='falha_na_ativacao';receipt['error']=str(error);save_receipt()
        print('Falha na ativação. Repondo SOMENTE a imagem/configuração anterior, sem restaurar banco...',flush=True)
        try:
            atomic_config(original)
            compose('up','-d','--no-deps','--no-build','--pull','never','--wait','--wait-timeout','120','app')
            restored=health()
            if not restored.get('ok') or restored.get('version')!=previous_version or inspect(APP)['Image']!=before_app['Image']:
                raise RuntimeError('Saúde da imagem anterior não confirmada.')
            receipt['status']='imagem_anterior_reposta';receipt['rollback_health']=restored;save_receipt()
            print('Versão anterior reposta. Banco atual preservado. Recibo: '+str(receipt_path),flush=True)
        except BaseException as rollback_error:
            receipt['status']='verificar_manualmente';receipt['rollback_error']=str(rollback_error);save_receipt()
            print('Não foi possível confirmar a recuperação da aplicação. Preserve o banco e envie o recibo/log. '+str(receipt_path),file=sys.stderr)
        raise
    print('PRODUÇÃO ATIVADA: '+VERSION+'. Usuários e banco oficial preservados.',flush=True)
    print('Backup novo (catálogo verificado): '+str(dump))
    print('SHA256: '+receipt['backup_sha256'])
    print('Recibo: '+str(receipt_path))
    if not receipt.get('public_verified'):
        print('Saúde local aprovada; confira o domínio público com o comando abaixo.')
    print('curl --max-time 15 --fail --silent --show-error https://gdaestoque.duckdns.org/api/health')

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true')
    args=parser.parse_args()
    try:
        with (ROOT/'ops/.ativacao-gda.lock').open('a') as lock:
            try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError:raise RuntimeError('Outra ativação está em andamento. Não execute duas vezes simultaneamente.')
            main(args.apply)
    except Exception as exc:
        print('PAROU:',exc,file=sys.stderr);sys.exit(1)
