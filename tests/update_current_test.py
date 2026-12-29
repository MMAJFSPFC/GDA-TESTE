import copy
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('official_update',Path(__file__).resolve().parents[1]/'scripts/update-current.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
CONFIG='''services:
  postgres:
    image: postgres:18-bookworm
  app:
    image: old-app:1.0.6-vps.1
    build:
      context: ../old-source
volumes:
  postgres_data:
'''
class UpdateFlow(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name);self.cfg=self.root/'ops/compose.yaml';self.cfg.parent.mkdir();self.cfg.write_text(CONFIG);(self.root/'ops/.env').write_text('SYNTHETIC=1')
  self.events=[];self.version='1.0.6-vps.1';self.previous_version='1.0.6-vps.1';self.fail=False;self.backup_fail=False
  self.patches=[patch.object(m,'ROOT',self.root),patch.object(m,'CFG',self.cfg),patch.object(m,'SOURCE',self.root/'source'),patch.object(m,'verify_source',lambda:None),patch.object(m,'inspect',self.inspect),patch.object(m,'image_id',lambda tag:'new-image' if tag==m.NEW_TAG else 'old-image'),patch.object(m,'docker',self.docker),patch.object(m,'compose',self.compose),patch.object(m,'health',self.health),patch.object(m,'snapshot',lambda:{'users':{'u':'unchanged'},'counts':{'products':10,'users':1}})]
  for p in self.patches:p.start()
 def tearDown(self):
  for p in reversed(self.patches):p.stop()
  self.temp.cleanup()
 def inspect(self,name):
  return {'Id':'same-db' if name==m.DB else 'old-container' if self.version!=m.VERSION else 'new-container','Image':'new-image' if self.version==m.VERSION and name==m.APP else 'old-image','State':{'Running':True},'Config':{'Labels':{'com.docker.compose.project':m.PROJECT},'Env':['PGHOST=postgres','PGDATABASE=gda','PGUSER=gda_app','NODE_VERSION='+('24-new' if self.version==m.VERSION else '24-old')]},'Mounts':[{'Type':'volume','Name':m.PROJECT+'_postgres_data'}] if name==m.DB else [],'HostConfig':{'PortBindings':{'3000/tcp':[{'HostIp':'127.0.0.1','HostPort':'18475'}]}}}
 def docker(self,*args,**kwargs):
  self.events.append(args)
  if 'pg_dump' in args:
   if self.backup_fail:raise RuntimeError('backup failure')
   kwargs['stdout'].write(b'synthetic-backup'*30)
  return SimpleNamespace(stdout='')
 def compose(self,*args,**kwargs):
  self.events.append(('compose',*args))
  if args[0]=='config' and '--format' in args:return SimpleNamespace(stdout=json.dumps({'services':{'app':{'image':'old-app:1.0.6-vps.1'}}}))
  if args[0]=='up':
   if m.NEW_TAG in self.cfg.read_text():
    if self.fail:raise RuntimeError('start failure')
    self.version=m.VERSION
   else:self.version=self.previous_version
  return SimpleNamespace(stdout='')
 def health(self,*args):return {'ok':True,'database':'postgresql','version':self.version}
 def test_preflight_does_not_stop_or_build(self):
  m.main(False);self.assertFalse(any(x[0]=='build' or 'stop' in x for x in self.events))
 def test_build_before_stop_and_verified_backup_before_up(self):
  m.main(True);self.assertEqual(self.version,m.VERSION)
  build=next(i for i,x in enumerate(self.events) if x[0]=='build');stop=next(i for i,x in enumerate(self.events) if 'stop' in x);dump=next(i for i,x in enumerate(self.events) if 'pg_dump' in x);verify=next(i for i,x in enumerate(self.events) if 'pg_restore' in x);up=next(i for i,x in enumerate(self.events) if 'up' in x)
  self.assertLess(build,stop);self.assertLess(stop,dump);self.assertLess(dump,verify);self.assertLess(verify,up)
  self.assertTrue(all(x[-1]=='app' for x in self.events if x[0]=='compose' and ('up' in x or 'stop' in x)))
  receipt=json.loads(next((self.root/'backups').glob('ativacao-*.json')).read_text());self.assertTrue(receipt['users_preserved']);self.assertFalse(receipt['database_restored']);self.assertEqual(receipt['image'],'new-image')
 def test_failed_start_restores_app_and_does_not_restore_database(self):
  self.fail=True
  with self.assertRaisesRegex(RuntimeError,'start failure'):m.main(True)
  self.assertEqual(self.version,'1.0.6-vps.1');self.assertEqual(self.cfg.read_text(),CONFIG);self.assertFalse(any('pg_restore' in x and '--list' not in x for x in self.events))
 def test_failed_backup_does_not_install_new_app(self):
  self.backup_fail=True
  with self.assertRaisesRegex(RuntimeError,'backup failure'):m.main(True)
  self.assertEqual(self.version,'1.0.6-vps.1');self.assertEqual(self.cfg.read_text(),CONFIG)
 def test_v107_can_update_and_rollback_to_its_own_version(self):
  self.version='1.0.7-vps.1';self.previous_version='1.0.7-vps.1';self.fail=True
  with self.assertRaisesRegex(RuntimeError,'start failure'):m.main(True)
  self.assertEqual(self.version,'1.0.7-vps.1')
 def test_other_version_stops_before_build(self):
  self.version='1.0.4-vps.1'
  with self.assertRaisesRegex(RuntimeError,'inesperadas'):m.main(True)
  self.assertFalse(any(x[0]=='build' or 'stop' in x for x in self.events))
 def test_patch_changes_only_app_image_and_context(self):
  patched=m.patch_compose(CONFIG,'new-tag',Path('/new'))
  self.assertEqual(patched,CONFIG.replace('    image: old-app:1.0.6-vps.1','    image: "new-tag"').replace('      context: ../old-source','      context: "/new"'))
if __name__=='__main__':unittest.main()
