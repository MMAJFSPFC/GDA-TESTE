import copy
import importlib.util
from pathlib import Path
import unittest
spec=importlib.util.spec_from_file_location('installer',Path(__file__).resolve().parents[1]/'scripts/install-homolog.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

def instance(name,project,volume=None):
 return {'Id':name,'Config':{'Labels':{'com.docker.compose.project':project},'Env':['PGHOST=postgres','PGDATABASE=gda','PGUSER=gda_app']},'Mounts':([] if not volume else [{'Type':'volume','Name':volume}]),'NetworkSettings':{'Networks':{project+'_isolada':{}}}}
class Isolation(unittest.TestCase):
 def setUp(self):
  self.app=instance('homolog-app',m.PROJECT)
  self.db=instance('homolog-db',m.PROJECT,m.PROJECT+'_postgres_data')
  self.prodapp=instance('prod-app','prod');self.proddb=instance('prod-db','prod','prod_postgres_data')
 def validate(self):m.validate_isolation(self.app,self.db,self.prodapp,self.proddb)
 def test_accept_isolated(self):self.validate()
 def test_reject_production_volume(self):
  self.db['Mounts'][0]['Name']='prod_postgres_data'
  with self.assertRaises(RuntimeError):self.validate()
 def test_reject_same_container(self):
  self.db['Id']=self.proddb['Id']
  with self.assertRaises(RuntimeError):self.validate()
 def test_reject_wrong_database_target(self):
  self.app['Config']['Env'][0]='PGHOST=production'
  with self.assertRaises(RuntimeError):self.validate()
 def test_reject_other_network(self):
  self.app['NetworkSettings']['Networks']['production']={}
  with self.assertRaises(RuntimeError):self.validate()
 def test_reject_wrong_project(self):
  self.app['Config']['Labels']['com.docker.compose.project']='prod'
  with self.assertRaises(RuntimeError):self.validate()
if __name__=='__main__':unittest.main()
