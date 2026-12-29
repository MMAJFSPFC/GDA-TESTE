#!/usr/bin/env python3
"""Generate private per-install credentials; never overwrite an existing configuration."""
import argparse
import os
from pathlib import Path
import re
import secrets

p = argparse.ArgumentParser()
p.add_argument('--name', default='gda-vps-update')
p.add_argument('--port', type=int, default=18474)
a = p.parse_args()
if not re.fullmatch(r'[a-z][a-z0-9-]{2,50}', a.name) or not 1024 <= a.port <= 65535:
    p.error('Nome ou porta inválidos.')
root = Path(__file__).resolve().parent.parent
os.umask(0o077)
for folder in ['imports', 'backups']:
    (root / folder).mkdir(exist_ok=True, mode=0o700)
path = root / 'ops' / '.env'
with path.open('x') as f:
    f.write(f'COMPOSE_PROJECT_NAME={a.name}\nAPP_BIND_PORT={a.port}\n')
    f.write(f'PG_ADMIN_PASSWORD={secrets.token_hex(32)}\nPG_APP_PASSWORD={secrets.token_hex(32)}\n')
path.chmod(0o600)
print('Configuração criada. Nenhuma senha foi exibida. Guarde ops/.env para recuperação.')
