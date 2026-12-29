#!/usr/bin/env python3
"""Install this release only in the existing, isolated GDA homologation."""
from pathlib import Path
from datetime import datetime, timezone
import hashlib
import ipaddress
import json
import os
import subprocess
import sys
import urllib.request

VERSION = '1.0.5-vps.1'
PROJECT = 'gda-homolog-correcoes'
ROOT = Path.home() / 'gda-migracao' / PROJECT
SOURCE = Path(__file__).resolve().parents[1]
APP = PROJECT + '-app-1'
DB = PROJECT + '-postgres-1'
PROD_APP = 'gda-vps-final-20261208-app-1'
PROD_DB = 'gda-vps-final-20261208-postgres-1'
IMAGE = 'gda-homolog-correcoes-app:' + VERSION

def docker(*args, **kwargs):
    return subprocess.run(['sudo', 'docker', *map(str,args)],check=True,**kwargs)

def inspect(name):
    return json.loads(docker('inspect',name,capture_output=True,text=True).stdout)[0]

def compose(overlay,*args):
    command=['compose','--project-name',PROJECT,'--env-file',ROOT/'.env','-f',ROOT/'compose.yaml']
    if overlay:
        command += ['-f',overlay]
    return docker(*command,*args)

def private(path,content):
    with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w') as f:
        f.write(content)

def volumes(info):
    return {m['Name'] for m in info['Mounts'] if m['Type']=='volume'}

def validate_isolation(app,db,prod_app,prod_db):
    for item in (app,db):
        if item['Config'].get('Labels',{}).get('com.docker.compose.project') != PROJECT:
            raise RuntimeError('Rótulo inesperado: operação cancelada.')
    if app['Id']==prod_app['Id'] or db['Id']==prod_db['Id']:
        raise RuntimeError('Contêiner de homologação aponta para produção.')
    expected=PROJECT+'_postgres_data'
    if volumes(db)!={expected} or volumes(db)&volumes(prod_db):
        raise RuntimeError('Volume da homologação não está isolado.')
    env=dict(line.split('=',1) for line in app['Config'].get('Env',[]) if '=' in line)
    if any(env.get(k)!=v for k,v in {'PGHOST':'postgres','PGDATABASE':'gda','PGUSER':'gda_app'}.items()) or env.get('DATABASE_URL'):
        raise RuntimeError('Destino do banco inesperado na homologação.')
    expected_net=PROJECT+'_isolada'
    if set(app['NetworkSettings']['Networks'])!={expected_net} or set(db['NetworkSettings']['Networks'])!={expected_net}:
        raise RuntimeError('Rede da homologação inesperada.')

def health():
    script="fetch('http://127.0.0.1:3000/api/health').then(async r=>{if(!r.ok)process.exit(1);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(1))"
    return json.loads(docker('exec',APP,'node','-e',script,capture_output=True,text=True).stdout)

def user_fingerprint():
    sql="SELECT md5(COALESCE(string_agg(doc_id || data::text, '' ORDER BY doc_id),'')) FROM gda_documents WHERE collection='users';"
    return docker('exec',DB,'psql','-X','-At','-v','ON_ERROR_STOP=1','-U','gda_admin','-d','gda','-c',sql,capture_output=True,text=True).stdout.strip()

def print_tunnel():
    app=inspect(APP)
    address=app['NetworkSettings']['Networks'][PROJECT+'_isolada']['IPAddress']
    if not ipaddress.ip_address(address).is_private:
        raise RuntimeError('IP da homologação inesperado.')
    print('\nNo PowerShell do Windows, deixe esta conexão aberta:')
    print(f'ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:18476:{address}:3000 infinita')
    print('No navegador do Windows: http://127.0.0.1:18476')

def verify_source():
    manifest=json.loads((SOURCE/'MANIFEST-SHA256.json').read_text())
    for name,expected in manifest.items():
        path=SOURCE/name
        if not path.resolve().is_relative_to(SOURCE) or not path.is_file() or path.is_symlink():
            raise RuntimeError('Caminho inesperado no pacote: '+name)
        if hashlib.file_digest(path.open('rb'),'sha256').hexdigest()!=expected:
            raise RuntimeError('Arquivo modificado/incompleto: '+name)

def main():
    if set(sys.argv[1:])-{'--apply','--print-tunnel'}:
        raise RuntimeError('Use sem argumentos para conferir ou --apply para instalar SOMENTE na homologação.')
    if '--print-tunnel' in sys.argv:
        print_tunnel();return
    verify_source()
    before_app,before_db=inspect(APP),inspect(DB)
    prod_app,prod_db=inspect(PROD_APP),inspect(PROD_DB)
    validate_isolation(before_app,before_db,prod_app,prod_db)
    info=json.loads(docker('network','inspect',PROJECT+'_isolada',capture_output=True,text=True).stdout)[0]
    if not info.get('Internal'):
        raise RuntimeError('Rede de teste perdeu o isolamento externo.')
    current=health()
    if not current.get('ok'):
        raise RuntimeError('Homologação não está saudável antes da instalação.')
    print('Conferido: pacote íntegro, aplicação e PostgreSQL exclusivos da homologação.',flush=True)
    if '--apply' not in sys.argv:
        print('Para instalar na cópia de teste: python3 scripts/install-homolog.py --apply');return
    if current.get('version')==VERSION:
        print('Esta versão já está ativa na homologação. Nenhuma reinstalação executada.');print_tunnel();return
    if current.get('version') not in {'1.0.4-vps.1'}:
        raise RuntimeError('Versão anterior inesperada. Pare e confira o estado.')
    # Build first. No service is paused while compiling.
    docker('build','-t',IMAGE,SOURCE)
    stamp=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    backup_dir=ROOT/'backups';backup_dir.mkdir(mode=0o700,exist_ok=True)
    dump=backup_dir/f'homolog-antes-1.0.5-{stamp}.dump'
    overlay=ROOT/f'release-1.0.5-{stamp}.yaml'
    rollback=ROOT/f'rollback-1.0.5-{stamp}.yaml'
    private(overlay,'services:\n  app:\n    image: '+json.dumps(IMAGE)+'\n')
    private(rollback,'services:\n  app:\n    image: '+json.dumps(before_app['Image'])+'\n')
    users_before=user_fingerprint()
    try:
        docker('stop',APP)
        with os.fdopen(os.open(dump,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'wb') as f:
            docker('exec',DB,'pg_dump','-U','gda_admin','-d','gda','-Fc',stdout=f)
        with dump.open('rb') as f:
            docker('exec','-i',DB,'pg_restore','--list',stdin=f,stdout=subprocess.DEVNULL)
        compose(overlay,'up','-d','--no-deps','--no-build','--wait','--wait-timeout','120','app')
        after=inspect(APP)
        validate_isolation(after,inspect(DB),prod_app,prod_db)
        latest=health()
        if not latest.get('ok') or latest.get('version')!=VERSION:
            raise RuntimeError('Saúde/versão da nova homologação não conferem.')
        if user_fingerprint()!=users_before:
            raise RuntimeError('Cadastros de usuários mudaram durante a ativação. Confira antes de prosseguir.')
        if inspect(PROD_APP)['Id']!=prod_app['Id'] or inspect(PROD_DB)['Id']!=prod_db['Id']:
            raise RuntimeError('Contêineres de produção mudaram durante a instalação. Confira o estado.')
        receipt={'project':PROJECT,'version':VERSION,'image_id':after['Image'],'overlay':str(overlay),'backup':str(dump),'backup_sha256':hashlib.file_digest(dump.open('rb'),'sha256').hexdigest(),'users_preserved':True,'homolog_health':latest,'production_container_ids_preserved':True,'production_database_restored':False}
        receipt_path=backup_dir/f'release-1.0.5-{stamp}.json'
        private(receipt_path,json.dumps(receipt,indent=2)+'\n')
        print('VERSÃO 1.0.5 ATIVA SOMENTE NA HOMOLOGAÇÃO. Usuários preservados.',flush=True)
        print('Backup da cópia de teste:',dump)
        print('Recibo:',receipt_path)
        print_tunnel()
    except BaseException:
        print('Falha na ativação. Repondo somente a imagem anterior da homologação...',flush=True)
        compose(rollback,'up','-d','--no-deps','--no-build','--wait','--wait-timeout','120','app')
        print('Imagem anterior reposta. Nenhuma restauração automática de banco foi executada.',flush=True)
        raise

if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        print('PAROU:',exc,file=sys.stderr)
        sys.exit(1)
