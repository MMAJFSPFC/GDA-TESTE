#!/usr/bin/env python3
"""Fail CI if operational data or literal access credentials are tracked."""
from pathlib import Path
import re
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[1]
BANNED_DIRS={'backups','imports','.ssh','.secrets','node_modules','recovered'}
BANNED_SUFFIXES={'.dump','.partial','.db','.sqlite','.sqlite3','.pem','.key','.p12','.pfx'}
TOKEN=re.compile(rb'(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})')
PRIVATE=re.compile(rb'-----BEGIN '+rb'(?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----')

def validate(paths):
    errors=[]
    for name in paths:
        p=Path(name)
        if p.is_absolute() or '..' in p.parts or any(d in BANNED_DIRS for d in p.parts) or (p.name.startswith('.env') and p.name!='.env.example') or p.suffix.lower() in BANNED_SUFFIXES:
            errors.append(name+': arquivo operacional/credencial não deve ser versionado');continue
        file=ROOT/p
        if file.is_symlink():errors.append(name+': links simbólicos não são permitidos na publicação');continue
        data=file.read_bytes()
        if PRIVATE.search(data) or TOKEN.search(data):errors.append(name+': possível credencial literal (valor não exibido)')
    return errors

if __name__=='__main__':
    paths=subprocess.check_output(['git','ls-files','-z'],cwd=ROOT).decode().split('\0')
    errors=validate([p for p in paths if p])
    if errors:print('\n'.join(errors),file=sys.stderr);sys.exit(1)
    print('Arquivos versionados conferidos: sem banco, .env, backups ou chaves privadas detectáveis.')
