import importlib.util
import io
import json
import tarfile
import tempfile
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
def module(name,path):
 spec=importlib.util.spec_from_file_location(name,ROOT/path);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
m=module('deploy','ops/github/deploy.py')
marker=module('marker','scripts/mark-deploy-ready.py')

def tar(files):
 b=io.BytesIO()
 with tarfile.open(fileobj=b,mode='w') as t:
  for name,text in files.items():
   data=text.encode();info=tarfile.TarInfo(name);info.size=len(data);t.addfile(info,io.BytesIO(data))
 return b.getvalue()

def instance(db=False,image='old-image'):
 return {'Id':'database-id' if db else 'app-id','Image':image,'Config':{'Labels':{'com.docker.compose.project':m.PROJECT},'Env':['PGHOST=postgres','PGDATABASE=gda','PGUSER=gda_app','PGPASSWORD=fixture-only']},'Mounts':[{'Type':'volume','Name':m.PROJECT+'_postgres_data'}] if db else [],'HostConfig':{'PortBindings':{'3000/tcp':[{'HostIp':'127.0.0.1','HostPort':'18475'}]}}}

class GuardTests(unittest.TestCase):
 def test_tar_valid(self):
  with tempfile.TemporaryDirectory() as d:
   target=Path(d)/'new';m.safe_extract(tar({'src/test.txt':'ok'}),target);self.assertEqual((target/'src/test.txt').read_text(),'ok')
 def test_traversal_and_secrets_rejected_before_extraction(self):
  for name in ['../escape','/absolute','.env','ops/.env','backups/customer.dump','imports/nfe.xml','id.key','.git/config']:
   with self.subTest(name=name),tempfile.TemporaryDirectory() as d:
    target=Path(d)/'new'
    with self.assertRaises(RuntimeError):m.safe_extract(tar({name:'blocked'}),target)
    self.assertFalse(target.exists())
 def test_symlink_rejected(self):
  b=io.BytesIO()
  with tarfile.open(fileobj=b,mode='w') as t:
   i=tarfile.TarInfo('link');i.type=tarfile.SYMTYPE;i.linkname='/etc';t.addfile(i)
  with tempfile.TemporaryDirectory() as d,self.assertRaises(RuntimeError):m.safe_extract(b.getvalue(),Path(d)/'new')
 def test_patch_keeps_database_environment_and_volumes(self):
  source='services:\n  app:\n    image: old\n    build:\n      context: /old\n    environment:\n      PGDATABASE: gda\n    volumes:\n      - ../imports:/imports:ro\n  postgres:\n    image: postgres:18\n    volumes: [postgres_data:/var/lib/postgresql]\n'
  result=m.patch_compose(source,'new','/new');self.assertEqual(result.replace('    image: "new"','    image: old').replace('      context: "/new"','      context: /old'),source)
 def test_wrong_resources_rejected(self):
  m.validate_resources(instance(),instance(True))
  for field in ('project','volume','host','port'):
   a,b=instance(),instance(True)
   if field=='project':a['Config']['Labels']['com.docker.compose.project']='other'
   if field=='volume':b['Mounts'][0]['Name']='other_data'
   if field=='host':a['Config']['Env'][0]='PGHOST=other'
   if field=='port':a['HostConfig']['PortBindings']['3000/tcp'][0]['HostPort']='12345'
   with self.subTest(field=field),self.assertRaises(RuntimeError):m.validate_resources(a,b)
 def test_users_not_removed_or_overwritten(self):
  m.verify_users({'users':{'a':'same'}},{'users':{'a':'same','b':'new'}})
  with self.assertRaises(RuntimeError):m.verify_users({'users':{'a':'same'}},{'users':{}})

class DeployFlow(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.base=Path(self.tmp.name);self.state=self.base/'state';self.state.mkdir();self.root=self.base/m.PROJECT;(self.root/'ops').mkdir(parents=True);(self.root/'ops/.env').write_text('test-fixture-only')
  self.cfg=self.root/'ops/compose.yaml';self.original='services:\n  app:\n    image: old\n    build:\n      context: /old\n  postgres:\n    image: postgres:18-bookworm\n'
  self.cfg.write_text(self.original);self.active='old-image';self.calls=[];self.fail_health=False;self.fail_backup=False;self.sha='a'*40
  self.patches=[patch.object(m,'STATE',self.state),patch.object(m,'inspect',self.inspect),patch.object(m,'health',self.health),patch.object(m,'docker',self.docker),patch.object(m,'run',self.command),patch.object(m,'snapshot',lambda:{'users':{'admin':'unchanged'},'counts':{'entries':12}}),patch.object(m,'backup',self.backup),patch.object(m.shutil,'disk_usage',lambda p:SimpleNamespace(free=10*1024**3))]
  for p in self.patches:p.start()
 def tearDown(self):
  for p in reversed(self.patches):p.stop()
  self.tmp.cleanup()
 def inspect(self,name):
  if name==m.APP:return instance(image=self.active)
  if name==m.DB:return instance(True)
  return {'Id':'old-image' if name=='old' else 'new-image'}
 def health(self):
  return {'ok':not(self.fail_health and self.active=='new-image'),'database':'postgresql','version':'1.0.5-vps.1','revision':self.sha if self.active=='new-image' else ''}
 def backup(self,path):
  self.calls.append(('backup',))
  if self.fail_backup:raise RuntimeError('backup incompleto')
  path.write_bytes(b'artificial backup fixture');return 'fixture-checksum'
 def command(self,*args,**kwargs):
  if args[0]=='git' and 'archive' in args:return SimpleNamespace(stdout=tar({'package.json':'{"version":"1.0.5-vps.1"}','package-lock.json':'{}','Dockerfile':'FROM node:24','server.ts':'// fixture'}))
  raise AssertionError(args)
 def docker(self,*args,**kwargs):
  self.calls.append(args)
  if args[0]=='build':return SimpleNamespace(stdout='')
  if args[0]=='compose':
   if 'config' in args and '--format' in args:return SimpleNamespace(stdout=json.dumps({'services':{'app':{'image':'old' if self.active=='old-image' else 'new'},'postgres':{'image':'postgres:18-bookworm'}}}))
   if 'up' in args:self.active='old-image' if self.cfg.read_text()==self.original else 'new-image'
   return SimpleNamespace(stdout='')
  raise AssertionError(args)
 def deploy(self):m.deploy({'repository':'GabrielMAlmeida/gda-estoque','production_root':str(self.root)},self.base/'mirror',self.sha)
 def test_success_builds_before_stop_and_backs_up_before_up(self):
  self.deploy();self.assertEqual(self.active,'new-image');self.assertTrue((self.state/'last-success.json').is_file())
  events=['build' if a[0]=='build' else 'backup' if a[0]=='backup' else 'stop' if 'stop' in a else 'up' if 'up' in a else '' for a in self.calls]
  self.assertLess(events.index('build'),events.index('stop'));self.assertLess(events.index('stop'),events.index('backup'));self.assertLess(events.index('backup'),events.index('up'))
  self.assertFalse(any(a[0]=='compose' and ('down' in a or 'postgres' in a) for a in self.calls));self.assertNotIn('pg_restore',str(self.calls))
 def test_bad_health_restores_only_previous_app(self):
  self.fail_health=True
  with self.assertRaises(RuntimeError):self.deploy()
  self.assertEqual(self.active,'old-image');self.assertEqual(self.cfg.read_text(),self.original);self.assertFalse((self.state/'last-success.json').exists())
  receipt=json.loads(next((self.root/'backups').glob('github-*.json')).read_text());self.assertEqual(receipt['status'],'imagem_anterior_reposta');self.assertFalse(receipt['database_restored'])
 def test_backup_failure_never_switches_to_new_config(self):
  self.fail_backup=True
  with self.assertRaises(RuntimeError):self.deploy()
  self.assertEqual(self.cfg.read_text(),self.original);self.assertEqual(self.active,'old-image')
 def test_missing_disk_stops_before_build_and_stop(self):
  with patch.object(m.shutil,'disk_usage',lambda p:SimpleNamespace(free=0)),self.assertRaises(RuntimeError):self.deploy()
  self.assertFalse(any(a[0]=='build' or 'stop' in a for a in self.calls))
 def test_older_package_cannot_replace_newer_production(self):
  original_health=self.health
  with patch.object(m,'health',lambda:{**original_health(),'version':'1.0.8-vps.1'}),self.assertRaisesRegex(RuntimeError,'regressar'):
   self.deploy()
  self.assertEqual(self.active,'old-image');self.assertEqual(self.cfg.read_text(),self.original)
  self.assertFalse(any(a[0]=='build' or 'stop' in a for a in self.calls))

class Marker(unittest.TestCase):
 def setUp(self):
  self.env=patch.dict('os.environ',{'GITHUB_REPOSITORY':'GabrielMAlmeida/gda-estoque','GITHUB_REF':'refs/heads/main','GITHUB_SHA':'a'*40,'GITHUB_TOKEN':'fixture-token'});self.env.start()
 def tearDown(self):self.env.stop()
 def test_stale_main_never_marks_ready(self):
  with patch.object(marker,'api',return_value={'object':{'sha':'b'*40}}) as api:marker.main();self.assertEqual(api.call_count,1)
 def test_ready_branch_fast_forward_only(self):
  with patch.object(marker,'api',side_effect=[{'object':{'sha':'a'*40}},{},{}]) as api:
   marker.main();self.assertEqual(api.call_args.args[-1],{'sha':'a'*40,'force':False})
 def test_missing_ready_branch_created(self):
  missing=urllib.error.HTTPError('fixture',404,'missing',{},None)
  with patch.object(marker,'api',side_effect=[{'object':{'sha':'a'*40}},missing,{}]) as api:
   marker.main();self.assertEqual(api.call_args.args[-2: ],('POST',{'ref':'refs/heads/deploy-ready','sha':'a'*40}))
 def test_other_branch_rejected(self):
  with patch.dict('os.environ',{'GITHUB_REF':'refs/heads/work'}),patch.object(marker,'api') as api,self.assertRaises(RuntimeError):marker.main()
  api.assert_not_called()

if __name__=='__main__':unittest.main()
