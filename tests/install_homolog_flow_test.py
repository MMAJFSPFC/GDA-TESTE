import copy
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import tempfile
import unittest
spec=importlib.util.spec_from_file_location('homolog',Path(__file__).resolve().parents[1]/'scripts/install-homolog.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

def instance(name,project,db=False,image='old-index'):
 return {'Id':name,'Image':image,'Config':{'Labels':{'com.docker.compose.project':project},'Env':['PGHOST=postgres','PGDATABASE=gda','PGUSER=gda_app']},'Mounts':([{'Type':'volume','Name':project+'_postgres_data'}] if db else []),'NetworkSettings':{'Networks':{project+'_isolada':{'IPAddress':'172.28.0.3'}}}}
class Flow(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name);self.events=[];self.version='1.0.4-vps.1';self.fail=False
  self.app=instance('test-app',m.PROJECT);self.db=instance('test-db',m.PROJECT,True);self.prod=instance('prod-app','prod');self.proddb=instance('prod-db','prod',True)
  self.patches=[patch.object(m,'ROOT',self.root),patch.object(m,'SOURCE',self.root/'source'),patch.object(m,'verify_source',lambda:None),patch.object(m,'inspect',self.inspect),patch.object(m,'health',lambda:{'ok':True,'version':self.version}),patch.object(m,'user_fingerprint',lambda:'same-users'),patch.object(m,'docker',self.docker),patch.object(m,'compose',self.compose)]
  for p in self.patches:p.start()
 def tearDown(self):
  for p in reversed(self.patches):p.stop()
  self.temp.cleanup()
 def inspect(self,name):
  if name==m.APP:
   a=copy.deepcopy(self.app);a['Image']='actual-docker-index' if self.version==m.VERSION else 'old-index';return a
  return copy.deepcopy({m.DB:self.db,m.PROD_APP:self.prod,m.PROD_DB:self.proddb}[name])
 def docker(self,*args,**kwargs):
  self.events.append(args)
  if args[:2]==('network','inspect'):return SimpleNamespace(stdout=json.dumps([{'Internal':True}]))
  if 'pg_dump' in args:kwargs['stdout'].write(b'fake-dump-for-flow-test'*10)
  return SimpleNamespace(stdout='')
 def compose(self,overlay,*args):
  self.events.append(('compose',str(overlay),*args))
  if args[0]=='up':
   if m.IMAGE in Path(overlay).read_text():
    if self.fail:raise RuntimeError('simulated start failure')
    self.version=m.VERSION
   else:self.version='1.0.4-vps.1'
  return SimpleNamespace(stdout='')
 def runmain(self,apply=False):
  with patch.object(m.sys,'argv',['install-homolog.py']+(['--apply'] if apply else [])):m.main()
 def test_v103_preflight_accepted_without_service_mutation(self):
  self.runmain();self.assertFalse(any(c[0] in ('build','stop','compose') for c in self.events))
 def test_v102_rejected_before_build(self):
  self.version='1.0.2-vps.1'
  with self.assertRaisesRegex(RuntimeError,'anterior inesperada'):self.runmain(True)
  self.assertFalse(any(c[0]=='build' for c in self.events))
 def test_apply_only_homolog_and_records_actual_docker_index(self):
  self.runmain(True);self.assertEqual(self.version,m.VERSION)
  receipt=json.loads(next((self.root/'backups').glob('release-1.0.5-*.json')).read_text());self.assertEqual(receipt['image_id'],'actual-docker-index');self.assertFalse(receipt['production_database_restored'])
  self.assertTrue(all(c[1]==m.APP for c in self.events if c[0]=='stop'))
 def test_failed_activation_restores_previous_homolog_image(self):
  self.fail=True
  with self.assertRaisesRegex(RuntimeError,'start failure'):self.runmain(True)
  self.assertEqual(self.version,'1.0.4-vps.1')
 def test_interrupt_after_stop_also_recovers_previous_app(self):
  saved=self.docker
  def interrupted(*args,**kwargs):
   if args[0]=='stop':self.events.append(args);raise KeyboardInterrupt()
   return saved(*args,**kwargs)
  with patch.object(m,'docker',interrupted):
   with self.assertRaises(KeyboardInterrupt):self.runmain(True)
  self.assertEqual(self.version,'1.0.4-vps.1')
  self.assertTrue(any(c[0]=='compose' and 'up' in c for c in self.events))
 def test_already_current_does_not_rebuild(self):
  self.version=m.VERSION;self.runmain(True);self.assertFalse(any(c[0]=='build' for c in self.events))
if __name__=='__main__':unittest.main()
