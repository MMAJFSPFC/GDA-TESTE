#!/usr/bin/env python3
"""Advance only the CI-approved ref of the current main commit, never a stale run."""
import json
import os
import re
import urllib.request
import urllib.error

def api(repo,path,token,method='GET',data=None):
    req=urllib.request.Request('https://api.github.com/repos/'+repo+path,method=method,headers={'Authorization':'Bearer '+token,'Accept':'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'},data=None if data is None else json.dumps(data).encode())
    with urllib.request.urlopen(req,timeout=30) as response:return json.load(response)

def main():
    repo=os.environ['GITHUB_REPOSITORY'];sha=os.environ['GITHUB_SHA'];token=os.environ['GITHUB_TOKEN']
    if repo!='GabrielMAlmeida/gda-estoque' or os.environ['GITHUB_REF']!='refs/heads/main' or not re.fullmatch('[a-f0-9]{40}',sha):raise RuntimeError('Publicação permitida somente na main do repositório oficial.')
    current=api(repo,'/git/ref/heads/main',token)['object']['sha']
    if current!=sha:print('Há uma revisão mais recente na main. Este teste antigo não será publicado.');return
    try:api(repo,'/git/ref/heads/deploy-ready',token)
    except urllib.error.HTTPError as error:
        if error.code!=404:raise
        api(repo,'/git/refs',token,'POST',{'ref':'refs/heads/deploy-ready','sha':sha})
    else:api(repo,'/git/refs/heads/deploy-ready',token,'PATCH',{'sha':sha,'force':False})
    print('Revisão aprovada para a VPS: '+sha)

if __name__=='__main__':main()
