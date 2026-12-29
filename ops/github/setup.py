#!/usr/bin/env python3
"""One-time VPS setup. Only a read-only public deploy key is shared with GitHub."""
from pathlib import Path
import argparse
import importlib.util
import json
import os
import pwd
import re
import subprocess
import urllib.request

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('gda_deploy',HERE/'deploy.py')
worker=importlib.util.module_from_spec(spec);spec.loader.exec_module(worker)
STATE=worker.STATE
LIB=Path('/usr/local/lib/gda-github')

def main(args):
    if os.geteuid()!=0:raise RuntimeError('Execute este configurador com sudo.')
    if args.pause:
        cfg=json.loads((STATE/'config.json').read_text());cfg['enabled']=False;worker.atomic_json(STATE/'config.json',cfg)
        worker.run('systemctl','disable','--now','gda-github.timer')
        print('Publicação automática pausada. A aplicação continua funcionando.');return
    if not re.fullmatch('[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+',args.repository):raise RuntimeError('Repositório inválido.')
    owner=os.environ.get('SUDO_USER')
    if not owner or owner=='root':raise RuntimeError('Use sudo a partir da conta infinitaadmin.')
    root=Path(pwd.getpwnam(owner).pw_dir)/'gda-migracao'/worker.PROJECT
    app,db=worker.inspect(worker.APP),worker.inspect(worker.DB);worker.validate_resources(app,db)
    if not worker.health().get('ok'):raise RuntimeError('Produção não está saudável. Nada será habilitado.')
    STATE.mkdir(mode=0o700,parents=True,exist_ok=True);STATE.chmod(0o700)
    existing=STATE/'config.json'
    if existing.exists():
        cfg=json.loads(existing.read_text())
        if cfg['repository']!=args.repository or cfg['production_root']!=str(root):raise RuntimeError('Configuração anterior aponta para outra origem. Não sobrescrevi.')
    else:
        cfg={'repository':args.repository,'production_root':str(root),'enabled':False};worker.atomic_json(existing,cfg)
    key=STATE/'id_ed25519'
    if not key.exists():worker.run('ssh-keygen','-q','-t','ed25519','-N','','-C','gda-github-read-only','-f',key)
    key.chmod(0o600)
    if not (STATE/'known_hosts').exists():
        with urllib.request.urlopen('https://api.github.com/meta',timeout=20) as r:meta=json.load(r)
        keys=meta.get('ssh_keys',[])
        if not keys or any(not re.fullmatch(r'(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]+',k) for k in keys):raise RuntimeError('Chaves públicas oficiais do GitHub inesperadas.')
        worker.atomic_text(STATE/'known_hosts',''.join('github.com '+k+'\n' for k in keys))
    LIB.mkdir(mode=0o755,parents=True,exist_ok=True)
    worker.atomic_text(LIB/'deploy.py',(HERE/'deploy.py').read_text(),0o755)
    worker.atomic_text(LIB/'setup.py',Path(__file__).read_text(),0o755)
    print('\nNo GitHub: Settings → Deploy keys → Add deploy key.')
    print('Título: VPS GDA (somente leitura). Deixe Allow write access DESMARCADO.')
    print('CHAVE PÚBLICA (pode compartilhar; a chave privada fica somente na VPS):')
    print(key.with_suffix('.pub').read_text().strip(),flush=True)
    if not args.activate:
        print('\nPreparação concluída. Nenhuma publicação automática foi habilitada.')
        print('Após cadastrar a chave pública, execute o configurador transferido com --activate.');return
    worker.approved_commit(cfg)
    unit='''[Unit]\nDescription=Publicar GDA a partir da revisão aprovada no GitHub\nAfter=network-online.target docker.service\nWants=network-online.target\n\n[Service]\nType=oneshot\nExecStart=/usr/bin/python3 /usr/local/lib/gda-github/deploy.py\nTimeoutStartSec=1800\nTimeoutStopSec=180\nUMask=0077\n'''
    timer='''[Unit]\nDescription=Buscar atualizações aprovadas do GDA no GitHub\n\n[Timer]\nOnBootSec=30s\nOnUnitInactiveSec=60s\nAccuracySec=5s\nUnit=gda-github.service\n\n[Install]\nWantedBy=timers.target\n'''
    worker.atomic_text(Path('/etc/systemd/system/gda-github.service'),unit,0o644)
    worker.atomic_text(Path('/etc/systemd/system/gda-github.timer'),timer,0o644)
    cfg['enabled']=True;worker.atomic_json(existing,cfg)
    worker.run('systemctl','daemon-reload');worker.run('systemctl','enable','--now','gda-github.timer')
    print('\nConexão habilitada. A VPS verifica a revisão aprovada pelo CI aproximadamente a cada minuto.')
    print('A primeira publicação cria backup novo, mantém o banco oficial e acrescenta a revisão Git à saúde.')
    print('Acompanhar: sudo journalctl -u gda-github.service -f')
    print('Pausar sem parar o sistema: sudo python3 /usr/local/lib/gda-github/setup.py --pause')

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--repository',default='GabrielMAlmeida/gda-estoque')
    p.add_argument('--activate',action='store_true');p.add_argument('--pause',action='store_true')
    try:main(p.parse_args())
    except Exception as exc:print('PAROU:',exc);raise SystemExit(1)
