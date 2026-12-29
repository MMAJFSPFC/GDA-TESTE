import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch, MagicMock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('gda_bootstrap', ROOT/'scripts/configure-github-vps.py')
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


def flags(**overrides):
    return argparse.Namespace(**({'check': False, 'prepare': False, 'activate': False, 'pause': False} | overrides))


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)/'owner'
        self.worker = bootstrap.get_worker()
        self.root = self.home/'gda-migracao'/self.worker.PROJECT
        (self.root/'ops').mkdir(parents=True)
        (self.root/'ops/.env').write_text('synthetic-environment-not-a-production-secret')
        (self.root/'ops/compose.yaml').write_text('synthetic-compose-fixture')
        (self.root/'backups').mkdir()
        self.backup = self.root/'backups/artificial.dump'
        self.backup.write_bytes(b'synthetic-backup-fixture'*20)
        self.state = Path(self.tmp.name)/'state'
        self.state.mkdir()
        self.lib = Path(self.tmp.name)/'lib'
        self.stage = Path(self.tmp.name)/'stage'
        self.docker = MagicMock(return_value=SimpleNamespace(returncode=0))
        self.run = MagicMock(return_value=SimpleNamespace(returncode=0))
        self.patches = [
            patch.object(bootstrap, 'get_worker', return_value=self.worker),
            patch.object(bootstrap.os, 'geteuid', return_value=0),
            patch.dict(os.environ, {'SUDO_USER': 'infinitaadmin'}),
            patch.object(bootstrap.pwd, 'getpwnam', return_value=SimpleNamespace(pw_dir=str(self.home))),
            patch.object(bootstrap.shutil, 'which', return_value='/synthetic/tool'),
            patch.object(bootstrap.shutil, 'disk_usage', return_value=SimpleNamespace(free=10*1024**3)),
            patch.object(bootstrap, 'LIB', self.lib),
            patch.object(bootstrap, 'STAGE', self.stage),
            patch.object(self.worker, 'STATE', self.state),
            patch.object(self.worker, 'inspect', side_effect=self.instance),
            patch.object(self.worker, 'health', return_value={'ok': True, 'database': 'postgresql', 'version': '1.0.8-vps.1'}),
            patch.object(self.worker, 'docker', self.docker),
            patch.object(self.worker, 'run', self.run),
        ]
        for item in self.patches:
            item.start()

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        self.tmp.cleanup()

    def instance(self, name):
        db = name == self.worker.DB
        return {'Config': {'Labels': {'com.docker.compose.project': self.worker.PROJECT},
                           'Env': ['PGHOST=postgres', 'PGDATABASE=gda', 'PGUSER=gda_app']},
                'Mounts': [{'Type': 'volume', 'Name': self.worker.PROJECT+'_postgres_data'}] if db else [],
                'HostConfig': {'PortBindings': {'3000/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '18475'}]}}}

    def config(self, **overrides):
        config = {'repository': bootstrap.REPOSITORY, 'production_root': str(self.root), 'enabled': False} | overrides
        (self.state/'config.json').write_text(json.dumps(config))
        return config

    def snapshot(self):
        return {str(p.relative_to(self.home)): (p.read_bytes(), p.stat().st_mtime_ns)
                for p in self.home.rglob('*') if p.is_file()}

    def test_check_reads_catalog_without_installing_or_stopping_anything(self):
        before = self.snapshot()
        bootstrap.main(flags(check=True))
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(self.stage.exists())
        self.assertFalse(self.lib.exists())
        self.run.assert_not_called()
        self.assertEqual(self.docker.call_args.args[:5], ('exec', '-i', self.worker.DB, 'pg_restore', '--list'))
        self.assertEqual(self.docker.call_count, 1)

    def test_missing_backup_blocks_preparation(self):
        self.backup.unlink()
        with self.assertRaisesRegex(RuntimeError, 'backup oficial'):
            bootstrap.main(flags(prepare=True))
        self.assertFalse(self.stage.exists())
        self.run.assert_not_called()

    def test_invalid_backup_blocks_preparation(self):
        self.docker.side_effect = RuntimeError('invalid synthetic archive')
        with self.assertRaises(RuntimeError):
            bootstrap.main(flags(prepare=True))
        self.assertFalse(self.stage.exists())
        self.run.assert_not_called()

    def test_wrong_database_volume_blocks_before_any_installation(self):
        original = self.instance
        def wrong(name):
            value = original(name)
            if name == self.worker.DB:
                value['Mounts'][0]['Name'] = 'unrelated-volume'
            return value
        with patch.object(self.worker, 'inspect', side_effect=wrong), self.assertRaisesRegex(RuntimeError, 'Volume'):
            bootstrap.main(flags(prepare=True))
        self.run.assert_not_called()
        self.docker.assert_not_called()

    def test_other_repository_is_not_replaced(self):
        self.config(repository='someone/other')
        before = (self.state/'config.json').read_bytes()
        with self.assertRaisesRegex(RuntimeError, 'outra origem'):
            bootstrap.main(flags(prepare=True))
        self.assertEqual((self.state/'config.json').read_bytes(), before)
        self.assertFalse(self.stage.exists())
        self.run.assert_not_called()

    def test_active_worker_cannot_be_replaced_by_prepare(self):
        self.config(enabled=True)
        with self.assertRaisesRegex(RuntimeError, 'já está habilitada'):
            bootstrap.main(flags(prepare=True))
        self.assertFalse(self.stage.exists())
        self.run.assert_not_called()

    def test_prepare_does_not_request_activation(self):
        bootstrap.main(flags(prepare=True))
        for name, expected in bootstrap.DIGESTS.items():
            self.assertEqual(hashlib.sha256((self.stage/name).read_bytes()).hexdigest(), expected)
        self.assertEqual(self.run.call_count, 1)
        self.assertNotIn('--activate', self.run.call_args.args)
        self.assertNotIn('systemctl', self.run.call_args.args)

    def test_activate_refuses_different_installed_worker(self):
        self.lib.mkdir()
        (self.lib/'deploy.py').write_text('unrelated installed worker')
        with self.assertRaisesRegex(RuntimeError, 'não confere'):
            bootstrap.main(flags(activate=True))
        self.run.assert_not_called()

    def test_activate_requires_matching_installed_sources(self):
        self.lib.mkdir()
        for name, content in bootstrap.PAYLOADS.items():
            (self.lib/name).write_text(content)
        bootstrap.main(flags(activate=True))
        self.assertIn('--activate', self.run.call_args.args)
        self.assertEqual(self.run.call_args.args[1], self.lib/'setup.py')

    def test_pause_is_available_even_if_production_is_unhealthy(self):
        self.lib.mkdir()
        (self.lib/'setup.py').write_text('synthetic installed configurator')
        self.worker.health.side_effect = RuntimeError('unhealthy')
        bootstrap.main(flags(pause=True))
        self.assertIn('--pause', self.run.call_args.args)
        self.worker.health.assert_not_called()

    def test_other_sudo_user_is_rejected(self):
        with patch.dict(os.environ, {'SUDO_USER': 'matheus'}), self.assertRaisesRegex(RuntimeError, 'infinitaadmin'):
            bootstrap.main(flags(check=True))
        self.run.assert_not_called()
        self.docker.assert_not_called()


class BundleTests(unittest.TestCase):
    def test_embedded_sources_match_reviewed_repository_files(self):
        for name, content in bootstrap.PAYLOADS.items():
            self.assertEqual(content, (ROOT/'ops/github'/name).read_text())
            self.assertEqual(hashlib.sha256(content.encode()).hexdigest(), bootstrap.DIGESTS[name])

    def test_corrupt_payload_is_rejected_before_execution(self):
        bad = {**bootstrap.PAYLOADS, 'deploy.py': 'raise RuntimeError("should not execute")'}
        with patch.dict(bootstrap.PAYLOADS, bad), self.assertRaisesRegex(RuntimeError, 'não confere'):
            bootstrap.get_worker()


if __name__ == '__main__':
    unittest.main()
