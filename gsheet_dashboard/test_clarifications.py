from datetime import datetime
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from clarifications import DEFAULTS, IST, ClarificationMonitor, next_check, public_cycle, settings, classify_orders
from portal_worker import PortalWorker
from preview_store import PreviewStore
from server import create_app
from workspace_backup import make_backup, restore_backup


class ClarificationsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        env = patch.dict(os.environ, DATATRACE_DESKTOP='1', DATATRACE_DESKTOP_TOKEN='test',
                         DATATRACE_USERNAME='fixture', DATATRACE_PASSWORD='fixture',
                         DATATRACE_EXTRACTOR_DIR='test', DATATRACE_CONNECTION_RECOVERY='0')
        env.start()
        self.addCleanup(env.stop)

    def test_backup_restores_orders_and_comments_and_rejects_invalid_history(self):
        store = PreviewStore(self.root / 'previews')
        monitor = ClarificationMonitor(store, None, None)
        row = dict(number='TEST-1', out=10, received=20, firstComment={'text': 'Question'},
                   replyComment={'text': 'Answer'})
        monitor.save(rows=[row], last=30)
        backup = make_backup(store).getvalue()
        monitor.save(rows=[dict(row, received='invalid')])
        broken = make_backup(store).getvalue()
        monitor.save(rows=[])
        restore_backup(store, backup)
        monitor.restore()
        self.assertEqual(monitor.data['rows'], [row])
        with self.assertRaisesRegex(ValueError, 'invalid clarification data'):
            restore_backup(store, broken)
        monitor.restore()
        self.assertEqual(monitor.data['rows'], [row])

    def test_receipt_and_completion_are_independent(self):
        base = dict(arrival=1, out=10, sla=20)
        for received, completed, receipt, completion, missed, within in [
            (15,18,'SLA Positive','SLA Positive',False,True),
            (20,20,'SLA Positive','SLA Positive',False,True),
            (15,21,'SLA Positive','SLA Negative',True,False),
            (21,23,'SLA Negative','SLA Negative',False,False),
            (21,None,'SLA Negative',None,False,False),
            (18,None,'SLA Positive',None,False,False),
            (None,None,None,None,False,False)
        ]:
            row=public_cycle(dict(base,received=received,completed=completed))
            self.assertEqual((row['receiptStatus'],row['completionStatus'],row['missed'],row['completedWithin']),
                             (receipt,completion,missed,within))
            self.assertEqual(row['remainingMs'],20-received if received else None)
            self.assertEqual(row['waiting'],received is None)
        incomplete=public_cycle(dict(base,completed=22))
        self.assertIsNone(incomplete['completed'])
        self.assertIsNone(incomplete['completionStatus'])
        self.assertFalse(incomplete['waiting'])
        unknown=public_cycle(dict(base,received=15,sla=None))
        self.assertIsNone(unknown['receiptStatus'])
        self.assertIsNone(unknown['remainingMs'])
        self.assertFalse(unknown['missed'])

    def test_history_keeps_titlevision_arrival_and_recomputes_status(self):
        store=PreviewStore(self.root/'previews')
        monitor=ClarificationMonitor(store,PortalWorker(self.root),threading.Event())
        row=dict(number='TPS-A',product='Full Title',arrival=100,out=105,sla=110,received=115)
        monitor.save(rows=[row])
        item={'Order Number':'TPS-A','Product':'Full Title','Arrival Time':'12/22/2026 09:15 AM'}
        store.restore(1,list(item),[item])
        result=monitor.snapshot()['rows'][0]
        self.assertEqual(result['arrival'],100)
        self.assertEqual(result['receiptStatus'],'SLA Negative')
        self.assertEqual(result['remainingMs'],-5)
        self.assertEqual(monitor.data['rows'],[row])

    def test_daily_and_interval_schedules(self):
        now = datetime(2026, 12, 31, 23, 59, tzinfo=IST)
        stamp = int(now.timestamp()*1000)
        self.assertEqual(next_check(DEFAULTS, stamp), None)
        self.assertEqual(next_check(dict(DEFAULTS, mode='interval'), stamp), stamp+600000)
        daily = settings(dict(DEFAULTS, mode='daily', times=['10:15','00:00','10:15']))
        self.assertEqual(next_check(daily, stamp), stamp+60000)
        self.assertEqual(next_check(daily, stamp+60000), stamp+616*60000)
        for invalid in [dict(minutes=0), dict(minutes=True), dict(mode='daily'), dict(times=['24:00'])]:
            with self.assertRaises(ValueError):
                settings({**DEFAULTS, **invalid})

    def test_new_and_existing_compare_active_orders_between_successful_runs(self):
        rows = [dict(number='TPS-A',active=True),dict(number='TPS-A',active=True),dict(number='TPS-B',active=True)]
        first = classify_orders([],rows)
        self.assertEqual([r['runGroup'] for r in first],['new']*3)
        second = classify_orders(first,[dict(first[0],active=False),dict(number='tps-B',active=True),
                                        dict(number='TPS-C',active=True)])
        self.assertEqual([r.get('runGroup') for r in second],[None,'existing','new'])
        self.assertEqual(classify_orders(second,rows)[0]['runGroup'],'new')

    def test_active_queue_does_not_include_retained_history_or_cancelled_orders(self):
        store=PreviewStore(self.root/'previews')
        monitor=ClarificationMonitor(store,PortalWorker(self.root),threading.Event())
        base=dict(out=10,sla=20,reason='Workflow Suspended')
        rows=[dict(base,number=str(i),active=True) for i in range(13)]
        rows.append(dict(base,number='14',active=True,reason='Task Suspended - Cannot Complete Order'))
        rows.append(dict(base,number='15',active=False))
        rows.append(dict(base,number='16',active=False,cancelled=True,issue='Missing reply'))
        monitor.save(rows=rows)
        public=monitor.snapshot()['rows']
        self.assertEqual(sum(r['active'] for r in public),14)
        self.assertEqual(sum(r['active'] and r['reason']=='Workflow Suspended' for r in public),13)
        self.assertEqual(sum(r['waiting'] for r in public),15)
        self.assertTrue(public[-1]['cancelled'])
        self.assertFalse(public[-1]['waiting'])

    def test_saved_schedule_starts_without_a_frontend_request(self):
        store = PreviewStore(self.root/'previews')
        monitor = ClarificationMonitor(store,PortalWorker(self.root),threading.Event())
        monitor.save(due=1,config=dict(DEFAULTS,mode='interval'),error='Previous error')
        entered,release = threading.Event(),threading.Event()
        comment = dict(user='Tester',timestamp='2026-12-21 10:30',text='First row')
        def check(kind,data):
            entered.set()
            release.wait(6)
            return [dict(number='TPS-A',active=True,firstComment=comment)]
        with patch.object(PortalWorker,'request',side_effect=check) as worker:
            app = create_app(store.root,start_scheduler=True)
            try:
                self.assertTrue(entered.wait(5))
                endpoint='/api/desktop/clarifications'
                read=lambda: app.test_client().get(endpoint,headers={'X-DataTrace-Token':'test'}).json
                running=read()
                self.assertTrue(running['running'] and running['automatic'] and running['started'])
                self.assertEqual(running['error'],'')
                release.set()
                for _ in range(100):
                    snapshot=read()
                    if not snapshot['running']:
                        break
                    threading.Event().wait(.02)
                self.assertIsNone(snapshot['started'])
                self.assertGreaterEqual(snapshot['duration'],0)
                self.assertEqual(snapshot['rows'][0]['firstComment'],comment)
                self.assertEqual(snapshot['rows'][0]['runGroup'],'new')
                self.assertGreater(snapshot['due'],snapshot['last'])
                worker.assert_called_once_with('clarifications',{'headless':True,'rows':[]})
            finally:
                release.set()
                app.extensions['stop_scheduler'].set()

    def test_manual_and_background_checks_share_history_and_do_not_overlap(self):
        store = PreviewStore(self.root/'previews')
        portal = PortalWorker(self.root)
        monitor = ClarificationMonitor(store, portal, threading.Event())
        entered, release = threading.Event(), threading.Event()
        reply = dict(timestamp='2026-12-21 10:45', user='Reviewer', text='Continue - ready')
        rows = [dict(number='TPS-A', key='key', url='internal', out=10, sla=20, received=15, replyComment=reply)]

        def check(kind, data):
            self.assertEqual(kind, 'clarifications')
            self.assertEqual(data, {'headless': False, 'rows': []})
            entered.set()
            release.wait(5)
            return rows

        with patch('clarifications.now_ms',return_value=100):
            monitor.configure(dict(DEFAULTS, mode='interval', minutes=3, headless=False))
            monitor.start(automatic=True)
            self.assertFalse(monitor.running)
        with patch.object(portal,'request',side_effect=check), patch('clarifications.now_ms',return_value=180100):
            monitor.start(automatic=True)
            self.assertTrue(entered.wait(2))
            with self.assertRaises(RuntimeError):
                monitor.start()
            monitor.configure(DEFAULTS)
            release.set()
            self.wait_for_idle(monitor)
        restored = ClarificationMonitor(store,portal,threading.Event())
        self.assertIsNone(restored.data['due'])
        self.assertEqual(restored.data['rows'],rows)
        self.assertNotIn('url', restored.snapshot()['rows'][0])
        self.assertEqual(restored.snapshot()['rows'][0]['replyComment'], reply)
        self.assertIsNone(public_cycle(dict(rows[0], received=9))['replyComment'])
        self.assertIsNone(public_cycle(dict(out=10, received=15))['replyComment'])
        with patch.object(portal,'request',side_effect=RuntimeError('Offline')):
            restored.start()
            self.wait_for_idle(restored)
        self.assertEqual(restored.data['error'],'Offline')
        self.assertEqual(restored.data['rows'],rows)
        self.assertFalse(portal.busy)

    def wait_for_idle(self, monitor):
        for _ in range(200):
            if not monitor.running:
                return
            threading.Event().wait(0.01)
        self.fail('Clarification check did not finish')

    def test_authenticated_desktop_routes(self):
        app = create_app(self.root/'previews')
        client = app.test_client()
        path = '/api/desktop/clarifications'
        self.assertEqual(client.get(path).status_code,401)
        headers = {'X-DataTrace-Token':'test'}
        self.assertEqual(client.get(path,headers=headers).json['config'],DEFAULTS)
        self.assertEqual(client.post(path,headers=headers,json={'action':'other'}).status_code,400)
        config = dict(DEFAULTS, mode='interval')
        self.assertEqual(client.post(path,headers=headers,json=config).json['config'],config)
        with patch.object(app.extensions['portal_worker'],'request',return_value=[]) as check, patch('builtins.print') as output:
            self.assertTrue(client.post(path,headers=headers,json={'action':'check'}).json['running'])
            for _ in range(100):
                result = client.get(path,headers=headers).json
                if not result['running']:
                    break
                threading.Event().wait(0.01)
            self.assertIsNotNone(result['last'])
            output.assert_any_call(f"DATATRACE_CLARIFICATIONS {result['last']}", flush=True)
            check.assert_called_once_with('clarifications', {'headless': True, 'rows': []})

    def test_only_committed_manual_checks_notify_desktop(self):
        portal = PortalWorker(self.root)
        monitor = ClarificationMonitor(PreviewStore(self.root/'previews'), portal, threading.Event())
        with patch('builtins.print') as output, patch.object(portal, 'request', return_value=[]) as check:
            monitor.configure(dict(DEFAULTS, mode='interval'))
            monitor.save(due=1)
            monitor.start(automatic=True)
            self.wait_for_idle(monitor)
            check.side_effect = RuntimeError('Offline')
            monitor.start()
            self.wait_for_idle(monitor)
            check.side_effect = None
            with patch.object(monitor,'save',side_effect=OSError('Full disk')):
                monitor.start()
                self.wait_for_idle(monitor)
            self.assertEqual(check.call_count, 3)
            output.assert_not_called()
