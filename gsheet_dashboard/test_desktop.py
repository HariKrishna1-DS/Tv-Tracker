from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import zipfile

import pandas as pd
from preview_store import PreviewStore
from production_cache import ProductionCache
from server import create_app
from workspace_backup import make_backup, restore_backup


class DesktopTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)

    def test_desktop_requests_require_token_and_health_never_calls_google(self):
        with patch.dict(os.environ, {'DATATRACE_DESKTOP': '1', 'DATATRACE_DESKTOP_TOKEN': 'test-secret'}):
            app = create_app(self.root / 'previews')
        client = app.test_client()
        with patch('server.target_worksheet', side_effect=AssertionError('Health must be local')):
            self.assertEqual(client.get('/api/state').status_code, 401)
            self.assertEqual(client.get('/api/health', headers={'X-DataTrace-Token': 'wrong'}).status_code, 401)
            response = client.get('/api/health', headers={'X-DataTrace-Token': 'test-secret'})
            self.assertTrue(response.json['ready'])
            self.assertIn("frame-ancestors 'none'", response.headers['Content-Security-Policy'])
        callback = Mock()
        app.config['DESKTOP_SHUTDOWN'] = callback
        self.assertEqual(client.post('/api/desktop/shutdown').status_code, 401)
        callback.assert_not_called()

    def test_web_cannot_use_native_data_endpoints(self):
        client = create_app(self.root / 'previews').test_client()
        self.assertEqual(client.post('/api/desktop/eta', json={'type': 'state'}).status_code, 404)
        self.assertEqual(client.get('/api/desktop/backup').status_code, 404)
        self.assertEqual(client.post('/api/desktop/restore', data=b'invalid').status_code, 404)

    def test_eta_requires_desktop_auth_and_idle_workspace_for_restore(self):
        with patch.dict(os.environ, {'DATATRACE_DESKTOP': '1', 'DATATRACE_DESKTOP_TOKEN': 'fixture'}):
            app = create_app(self.root / 'previews')
        portal = app.extensions['portal_worker']
        client = app.test_client()
        headers = {'X-DataTrace-Token': 'fixture'}
        self.assertEqual(client.post('/api/desktop/eta', json={'type': 'state'}).status_code, 401)
        self.assertIsNone(portal.process)
        portal.active = portal.writing = True
        self.assertEqual(client.get('/api/desktop/backup', headers=headers).status_code, 409)
        self.assertEqual(client.post('/api/desktop/restore', headers=headers).status_code, 409)
        self.assertEqual(client.post('/api/desktop/eta', json={'type': 'apply'}, headers=headers).status_code, 409)
        self.assertEqual(client.post('/api/desktop/shutdown', headers=headers).status_code, 409)
        self.assertIsNone(portal.process)

    def test_eta_background_schedule_is_local_opt_in_and_read_only(self):
        import threading
        from portal_worker import PortalWorker
        headers = {'X-DataTrace-Token': 'fixture'}
        url = '/api/desktop/eta/status'
        with patch.dict(os.environ, {'DATATRACE_DESKTOP': '1', 'DATATRACE_DESKTOP_TOKEN': 'fixture',
                                     'DATATRACE_USERNAME': 'fixture', 'DATATRACE_PASSWORD': 'fixture',
                                     'DATATRACE_HEADLESS': 'false', 'DATATRACE_CONNECTION_RECOVERY': '0'}):
            app = create_app(self.root / 'previews')
            client = app.test_client()
            portal = app.extensions['portal_worker']
            self.assertEqual(client.get(url).status_code, 401)
            self.assertEqual(client.get(url, headers=headers).json['schedule']['minutes'], 0)
            schedule = {'mode':'ground', 'minutes':15}
            self.assertEqual(client.post(url, headers=headers, json=schedule).status_code, 400)
            os.environ['DATATRACE_HEADLESS'] = 'true'
            self.assertEqual(client.post(url, headers=headers, json={'mode':'apply','minutes':15}).status_code, 400)
            self.assertEqual(client.post(url, headers=headers, json=schedule).status_code, 200)
            self.assertEqual(PortalWorker(self.root).schedule, schedule)
            stop = threading.Event()
            with patch.object(portal, 'request', return_value='started') as command:
                stop.set()
                portal.tick(stop)
                stop.clear()
                portal.active = True
                portal.tick(stop)
                command.assert_not_called()
                portal.active = False
                with patch('portal_worker.time.monotonic', return_value=100) as clock:
                    command.return_value = 'held'
                    portal.tick(stop)
                    self.assertTrue(portal.on_hold)
                    clock.return_value = 129
                    portal.tick(stop)
                    command.assert_called_once_with('preview-if-idle', 'ground')
                    command.reset_mock()
                    command.return_value = 'started'
                    clock.return_value = 130
                    portal.tick(stop)
                    self.assertFalse(portal.on_hold)
                    clock.return_value = 1029
                    portal.tick(stop)
                command.assert_called_once_with('preview-if-idle','ground')
                self.assertFalse(portal.busy)
                self.assertEqual(client.post(url, headers=headers, json={**schedule,'minutes':0}).status_code, 200)
                portal.tick(stop)
                command.assert_called_once()

    def test_eta_schedule_after_sleep_skips_backlog_and_respects_recovery(self):
        import threading
        from portal_worker import PortalWorker
        worker = PortalWorker(self.root)
        stop = threading.Event()
        with patch.dict(os.environ, {'DATATRACE_USERNAME': 'fixture', 'DATATRACE_PASSWORD': 'fixture',
                                     'DATATRACE_HEADLESS': 'true', 'DATATRACE_CONNECTION_RECOVERY': '0'}), \
                patch('portal_worker.time.monotonic', return_value=10) as clock, \
                patch.object(worker, 'request', return_value='started') as request:
            worker.configure({'mode': 'sla', 'minutes': 15})
            worker.tick(stop)
            request.assert_called_once_with('preview-if-idle', 'sla')
            request.reset_mock()
            clock.return_value += 8 * 3600
            os.environ['DATATRACE_CONNECTION_RECOVERY'] = '1'
            worker.tick(stop)
            os.environ['DATATRACE_CONNECTION_RECOVERY'] = '0'
            worker.active = True
            worker.tick(stop)
            request.assert_not_called()
            worker.active = False
            for _ in range(5):
                worker.tick(stop)
            request.assert_called_once_with('preview-if-idle', 'sla')
            request.reset_mock()
            # Repeated scheduled intervals must remain read-only even after wake.
            for _ in range(96):
                clock.return_value += 899
                worker.tick(stop)
                request.assert_not_called()
                clock.return_value += 1
                worker.tick(stop)
                request.assert_called_once_with('preview-if-idle', 'sla')
                request.reset_mock()

    def test_eta_backup_merges_history_or_rolls_back_capture_restore_on_conflict(self):
        import sqlite3
        from contextlib import closing
        store = PreviewStore(self.root / 'previews')
        store.save(pd.DataFrame([{'Order Number': '001'}]))
        with closing(sqlite3.connect(self.root / 'eta.sqlite')) as db:
            db.execute('CREATE TABLE operations(key TEXT PRIMARY KEY, payload TEXT NOT NULL)')
            db.execute('INSERT INTO operations VALUES (?,?)', ('one', json.dumps({'key': 'one'})))
            db.commit()
        raw = make_backup(store).getvalue()
        with zipfile.ZipFile(BytesIO(raw)) as archive:
            self.assertEqual(json.loads(archive.read('manifest.json'))['version'], 2)
        store.save(pd.DataFrame([{'Order Number': '002'}]))
        with self.assertRaisesRegex(ValueError, 'conflict'):
            restore_backup(store, raw, Mock(side_effect=ValueError('conflict')))
        self.assertEqual(len(store.list()), 2)
        merge = Mock()
        restore_backup(store, raw, merge)
        merge.assert_called_once_with([{'key': 'one'}])
        self.assertEqual(len(store.list()), 1)

    def test_cache_coalesces_reads_and_labels_offline_copy_with_original_time(self):
        file = self.root / 'cache.json'
        cache = ProductionCache(file, 'sheet-one', ttl=60)
        loader = Mock(return_value={'sheets': {'Overview': {'columns': ['Order Number'], 'rows': [{'Order Number': 'A'}]}}})
        first = cache.get(loader)
        self.assertEqual(cache.get(loader)['sheets'], first['sheets'])
        self.assertEqual(loader.call_count, 1)
        restarted = ProductionCache(file, 'sheet-one')
        offline = restarted.get(Mock(side_effect=OSError('offline')))
        self.assertTrue(offline['offline'])
        self.assertEqual(offline['updated_at'], first['updated_at'])
        self.assertEqual(offline['sheets'], first['sheets'])
        with self.assertRaises(RuntimeError):
            ProductionCache(file, 'a-different-sheet').get(Mock(side_effect=OSError('offline')))

    def test_backups_round_trip_and_exclude_credentials(self):
        store = PreviewStore(self.root / 'previews')
        first = store.save(pd.DataFrame([{'Order Number': '001'}]))
        store.mark_synced(first['id'], {'added': 1})
        (self.root / '.env').write_text('DATATRACE_PASSWORD=secret')
        (self.root / 'service_account.json').write_text('{"private_key":"secret"}')
        raw = make_backup(store).getvalue()
        with zipfile.ZipFile(BytesIO(raw)) as archive:
            self.assertEqual(set(archive.namelist()), {'manifest.json', 'previews.sqlite'})
        store.save(pd.DataFrame([{'Order Number': '002'}]))
        safety = restore_backup(store, raw)
        self.assertTrue(Path(safety).is_file())
        self.assertEqual(len(store.list()), 1)
        self.assertEqual(store.get(first['id'])['rows'][0]['Order Number'], '001')
        self.assertEqual(store.pending_count(), 0)
        self.assertEqual((self.root / '.env').read_text(), 'DATATRACE_PASSWORD=secret')

    def test_restore_accepts_existing_1_0_6_capture_settings(self):
        store = PreviewStore(self.root / 'previews')
        first = store.save(pd.DataFrame([{'Order Number': '001'}]))
        with store.connect() as connection:
            connection.execute('CREATE TABLE IF NOT EXISTS capture_settings (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)')
            connection.execute('INSERT INTO capture_settings VALUES (?,?)', (1, json.dumps({'auto_recover': False})))
        raw = make_backup(store).getvalue()
        store.save(pd.DataFrame([{'Order Number': '002'}]))
        restore_backup(store, raw)
        self.assertEqual(len(store.list()), 1)
        self.assertEqual(store.get(first['id'])['rows'][0]['Order Number'], '001')
        with store.connect() as connection:
            restored = json.loads(connection.execute('SELECT payload FROM capture_settings WHERE id=1').fetchone()[0])
        self.assertEqual(restored, {'auto_recover': False})


    def test_restore_rejects_invalid_1_0_6_capture_settings(self):
        store = PreviewStore(self.root / 'previews')
        first = store.save(pd.DataFrame([{'Order Number': 'SAFE'}]))
        with store.connect() as connection:
            connection.execute('CREATE TABLE IF NOT EXISTS capture_settings (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)')
            connection.execute('INSERT INTO capture_settings VALUES (?,?)', (1, json.dumps({'auto_recover': 'false'})))
        raw = make_backup(store).getvalue()
        with self.assertRaisesRegex(ValueError, 'invalid capture recovery settings'):
            restore_backup(store, raw)
        self.assertEqual(store.get(first['id'])['rows'][0]['Order Number'], 'SAFE')


    def test_restore_rejects_traversal_and_keeps_current_data(self):
        store = PreviewStore(self.root / 'previews')
        store.save(pd.DataFrame([{'Order Number': 'SAFE'}]))
        stream = BytesIO()
        with zipfile.ZipFile(stream, 'w') as archive:
            archive.writestr('../outside', 'bad')
        with self.assertRaises(ValueError):
            restore_backup(store, stream.getvalue())
        self.assertEqual(store.get(1)['rows'][0]['Order Number'], 'SAFE')

    def test_state_poll_does_not_deserialize_preview_history(self):
        store = PreviewStore(self.root / 'previews')
        store.save(pd.DataFrame([{'Order Number': f'{i:05}'} for i in range(5000)]))
        client = create_app(store.root).test_client()
        with patch.object(PreviewStore, 'history', side_effect=AssertionError('No full history on polling')):
            state = client.get('/api/state').json
            self.assertEqual(state['previews'][0]['row_count'], 5000)
            self.assertEqual(state['pending_sync'], 1)


if __name__ == '__main__':
    unittest.main()
