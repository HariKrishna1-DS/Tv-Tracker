from copy import deepcopy
from datetime import datetime
from io import BytesIO
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch, Mock

from flask import Flask
from openpyxl import Workbook, load_workbook
from capacity_calculations import capacity_date, capacity_days, capacity_details
from report_workspace import capacity_report, imported_snapshot, report_frames, register_report_routes, ReportWorkspace
from preview_store import PreviewStore
from tracker_sync import sheet_reports, FULL


def order(number, status='QC in Progress', received='10/01/2026 09:00 AM', completed=''):
    return {'Order Number':number, 'Product':'Full Title', 'Status':status,
            'In-Time':received, 'Out Time':completed, 'SLA Expiration':'10/20/2026 09:00 AM'}


class CapacityCalculationTests(unittest.TestCase):
    def setUp(self):
        clock = patch('report_workspace.current_capacity_month', return_value='2026-10')
        clock.start()
        self.addCleanup(clock.stop)

    def test_summary_only_uses_exact_daily_counts_without_carryover(self):
        reports={'daily':[
            {'Date':'2026-10-05','Received':31,'Completed':22,'Clarification':3,'Vendor Pending':1},
            {'Date':'2026-10-02','Received':414,'Completed':297,'Clarification':50,'Vendor Pending':30},
            {'Date':'2026-10-01','Received':323,'Completed':275,'Clarification':11,'Vendor Pending':11}], 'monthly':[]}
        saved=deepcopy(reports)
        result=capacity_report(reports, {'mode':'excel'})
        self.assertEqual([row['Received'] for row in result['daily']], [323,414,31])
        self.assertEqual(result['daily'][1]['Rollover Received'],0)
        self.assertEqual(result['monthly'][0]['Received'],768)
        self.assertEqual(result['monthly'][0]['Clarification'],64)
        self.assertEqual(result['monthly'][0]['Vendor Pending'],42)
        self.assertEqual([row['Completed'] for row in result['daily']], [275,297,22])
        self.assertEqual(reports,saved)
        self.assertEqual(capacity_report(reports, {'mode':'excel'}),result)

    def test_capacity_routes_export_search_and_edits_stay_on_excel_in_tracker_mode(self):
        from report_workspace import read_report_files
        from test_pdf_report_workspace import excel
        rows=[dict(order('REPEATED','Completed and Delivered',received='10/22/2026',completed='10/23/2026'),Date='10/22/2026'),
              dict(order('REPEATED',received='10/22/2026'),Date='10/22/2026')]
        rows[0]['S.No'] = '0671'
        rows[1]['S.No'] = '1669'
        imported=read_report_files([('full.xlsx',excel(rows))])
        with tempfile.TemporaryDirectory() as folder:
            workspace=ReportWorkspace(PreviewStore(Path(folder)/'previews'))
            workspace.save(mode='tracker',imported=imported,cloud_reset=False,cloud_baseline={'tracker tab':[]})
            tracker=Mock(side_effect=AssertionError('Capacity must not load queues or Google Sheets'))
            app=Flask(__name__)
            register_report_routes(app,workspace,threading.Lock(),tracker,tracker,lambda:None)
            client=app.test_client()
            result=client.get('/api/capacity-report').json
            self.assertEqual(result['mode'],'excel')
            self.assertEqual([(r['Date'],r['Received'],r['Completed']) for r in result['daily']],
                             [('2026-10-22',2,0),('2026-10-23',0,1)])
            search=client.get('/api/report-order-search?scope=capacity&search=REPEATED').json
            self.assertEqual(search['total'],2)
            self.assertEqual({row['Status']: row['No'] for row in search['rows']},
                             {'Completed and Delivered':'0671', 'QC in Progress':'1669'})
            details=client.get('/api/capacity-report/details?date=2026-10-23').json
            self.assertEqual(details['mode'],'excel')
            self.assertEqual(details['counts']['Received'],0)
            self.assertEqual(details['counts']['Completed'],1)
            export=client.get('/api/export/report?sheet=PR%20Excel')
            self.assertEqual(export.status_code,200)
            values=list(load_workbook(BytesIO(export.data),data_only=True)['PR Excel'].values)
            self.assertEqual(values[-1][1:3],(2,1))
            selected=search['rows'][1]
            editor=client.get('/api/order-details',query_string={'context':'capacity','mode':'excel',
                'order':'REPEATED','source_workbook':'full.xlsx','record_key':selected['_record_key']}).json
            with patch('threading.Thread.start'):
                saved=client.post('/api/order-details',json={'context':'capacity','mode':'excel',
                    'order_number':'REPEATED','source_workbook':'full.xlsx','record_key':selected['_record_key'],
                    'report_date':'2026-10-22','version':editor['version'],'changes':{'Out Time':'10/24/2026'}})
            self.assertEqual(saved.status_code,200,saved.json)
            self.assertEqual(workspace.read()['mode'],'tracker')
            after=client.get('/api/capacity-report').json
            self.assertEqual([(r['Date'],r['Received'],r['Completed']) for r in after['daily']],
                             [('2026-10-22',2,0),('2026-10-23',0,2)])
            tracker.assert_not_called()
            queue=imported_snapshot({'rows':[order('QUEUE',received='10/25/2026')],
                                    'columns':list(rows[0]),'files':[],'created':'2026-10-25'})
            queue['mode']='tracker'
            frames,report=report_frames(queue,workspace.read())
            self.assertEqual(frames['PR Excel'][-1][1:3],[2,2])
            self.assertNotIn('2026-10-25',[row['Date'] for row in report['daily']])

    def test_empty_import_never_falls_back_to_queue_for_capacity(self):
        with tempfile.TemporaryDirectory() as folder:
            workspace=ReportWorkspace(PreviewStore(Path(folder)/'previews'))
            forbidden=Mock(side_effect=AssertionError('Do not load queue rows'))
            app=Flask(__name__)
            register_report_routes(app,workspace,threading.Lock(),forbidden,forbidden,lambda:None)
            result=app.test_client().get('/api/capacity-report').json
            self.assertTrue(result['import_required'])
            self.assertEqual(result['daily'],[])
            self.assertEqual(result['monthly'],[])
            forbidden.assert_not_called()

    def test_proceed_and_revert_return_capacity_from_the_saved_workbook(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / 'TV Search Production Report.xlsx'
            book = Workbook()
            book.active.append(['Order Number', 'Product', 'Status', 'Arrival Date', 'Out Time'])
            book.active.append(['MOVE', 'Full Title', 'QC in Progress', datetime(2026, 10, 22), None])
            book.active.append(['DONE', 'Full Title', 'Completed and Delivered', datetime(2026, 10, 22), datetime(2026, 10, 22, 14)])
            book.save(source)
            book.close()

            capture = [order('MOVE', 'Assign to ABS', received='10/22/2026 09:00 AM'),
                       order('NEW', received='10/22/2026 10:00 AM')]
            store = PreviewStore(root / 'previews')
            store.restore(1, list(capture[0]), capture, created='2026-10-22T16:00:00Z')
            workspace = ReportWorkspace(store)
            app = Flask(__name__)
            offline = Mock(side_effect=RuntimeError('offline'))
            register_report_routes(app, workspace, threading.Lock(), offline, offline, lambda: None)
            client = app.test_client()

            completion = Workbook()
            completion.active.append(['Order Number', 'Completed Time (hours)'])
            completion.active.append(['DONE', datetime(2026, 10, 23, 15, 30)])
            stream = BytesIO()
            completion.save(stream)
            completion.close()
            stream.seek(0)
            upload = client.post('/api/production-report/completion-upload', data={'file': (stream, 'ExcelReport.xlsx')})
            self.assertEqual(upload.status_code, 200, upload.json)

            request = {'folder': str(root), 'shared_report_path': True, 'preview_id': 1,
                       'completion_token': upload.json['token']}
            check = client.post('/api/production-report/check', json=request)
            self.assertEqual(check.status_code, 200, check.json)
            initial = client.post('/api/capacity-report/refresh', json={'report_path': str(root)}).json
            original = initial['daily'][0]
            self.assertEqual((original['Received'], original['Completed'], original['Vendor Pending']), (2, 1, 0))

            applied = client.post('/api/production-report/proceed', json={**request, 'fingerprint': check.json['fingerprint']})
            self.assertEqual(applied.status_code, 200, applied.json)
            capacity = applied.json['capacity_report']
            self.assertEqual(capacity['source'], source.name)
            received, completed = capacity['daily']
            self.assertEqual((received['Received'], received['Completed'], received['Vendor Pending']), (3, 0, 1))
            self.assertEqual((completed['Date'], completed['Completed']), ('2026-10-23', 1))
            query = {'capacity_workbook': capacity['workbook_token']}
            details = client.get('/api/capacity-report/details', query_string={**query, 'date': '2026-10-23'}).json
            completed_orders = next(group['rows'] for group in details['groups'] if group['key'] == 'completed')
            self.assertEqual(completed_orders[0]['Out Time'], '10/23/2026 03:30:00 PM')

            restored = client.post('/api/production-report/revert', json={**request, 'token': applied.json['revert']['token']})
            self.assertEqual(restored.status_code, 200, restored.json)
            self.assertEqual(restored.json['capacity_report']['daily'], [original])

    def test_capacity_workbook_refresh_keeps_totals_search_details_and_export_on_the_same_file(self):
        from report_workspace import read_report_files
        from test_pdf_report_workspace import excel
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            file = root / 'TV Search Production Report.xlsx'
            row = order('PATH-1', received='10/22/2026', status='Completed and Delivered', completed='10/23/2026')
            file.write_bytes(excel([row]))
            workspace = ReportWorkspace(PreviewStore(root / 'previews'))
            imported = read_report_files([('import.xlsx', excel([order('IMPORT-1')]))])
            workspace.save(mode='tracker', imported=imported)
            forbidden = Mock(side_effect=AssertionError('The capacity workbook must not read queue or cloud data'))
            app = Flask(__name__)
            register_report_routes(app, workspace, threading.Lock(), forbidden, forbidden, lambda:None)
            client = app.test_client()
            def refresh():
                response = client.post('/api/capacity-report/refresh', json={'report_path': str(file)})
                self.assertEqual(response.status_code, 200, response.json)
                return response.json
            capacity = refresh()
            self.assertEqual(capacity['source'], file.name)
            self.assertEqual(capacity['monthly'][0]['Received'], 1)
            query = {'capacity_workbook': capacity['workbook_token']}
            search = client.get('/api/report-order-search', query_string={**query, 'scope':'capacity', 'search':'PATH-1'})
            self.assertEqual(search.json['rows'][0]['Order Number'], 'PATH-1')
            details = client.get('/api/capacity-report/details', query_string={**query, 'date':'2026-10-23'})
            self.assertEqual(details.json['counts']['Completed'], 1)
            exported = client.get('/api/export/report', query_string={**query, 'sheet':'PR Excel'})
            self.assertEqual(exported.status_code, 200)
            book = load_workbook(BytesIO(exported.data), data_only=True)
            self.assertEqual(list(book['PR Excel'].values)[-1][1:3], (1, 1))
            book.close()
            file.write_bytes(excel([row, order('PATH-2', received='10/22/2026')]))
            self.assertEqual(refresh()['monthly'][0]['Received'], 2)
            self.assertEqual(client.get('/api/capacity-report', query_string=query).json['monthly'][0]['Received'], 1)
            self.assertEqual(client.get('/api/capacity-report').json['source'], 'Imported Excel')
            self.assertEqual(client.get('/api/capacity-report?capacity_workbook=invalid').status_code, 409)
            self.assertEqual(client.post('/api/capacity-report/refresh', json={'report_path': str(file)},
                                         environ_base={'REMOTE_ADDR': '192.0.2.4'}).status_code, 403)
            self.assertEqual(workspace.read()['imported']['rows'][0]['Order Number'], 'IMPORT-1')
            forbidden.assert_not_called()

    def test_previous_month_pending_orders_do_not_increase_current_receipts(self):
        reports=sheet_reports({FULL:[order('A','Awaiting for Clarification',received='09/30/2026 09:00 AM'),
                                   order('B','Assign to ABS',received='09/30/2026 09:00 AM'),
                                   order('C',received='10/02/2026 09:00 AM')]})
        result=capacity_report(reports, {'selected_date':'2026-10-02'})
        self.assertEqual(result['daily'][0]['Received'],1)
        self.assertEqual(result['daily'][0]['Raw Received'],1)
        self.assertEqual(result['monthly'][1]['Received'],1)

    def test_in_house_order_counts_on_actual_completion_day_once(self):
        pending=order('P')
        before=capacity_report(sheet_reports({FULL:[pending]}), {'mode':'tracker'})
        self.assertEqual(before['daily'][0]['In-House Pending'],1)
        completed=dict(pending, Status='Completed and Delivered', **{'Out Time':'10/03/2026 01:30 PM'})
        reports=sheet_reports({FULL:[completed,order('Q','Cancelled',completed='10/03/2026 02:00 PM')]})
        result=capacity_report(reports, {'mode':'tracker'})
        self.assertEqual([(r['Date'],r['Received'],r['Completed']) for r in result['daily']],
                         [('2026-10-01',2,0),('2026-10-02',0,2)])
        self.assertEqual(result['monthly'][0]['Completed'],2)
        self.assertEqual(result['monthly'][0]['Capacity'],1400)
        self.assertEqual(reports['daily'][0]['Completed'],2)

    def test_existing_completion_day_moves_counts_without_double_counting(self):
        reports=sheet_reports({FULL:[order('A','Completed and Delivered',completed='10/02/2026 10:00 AM'),
                                   order('B','Completed and Delivered',received='10/02/2026 09:00 AM',completed='10/02/2026 11:00 AM'),
                                   order('C','Search In Progress',completed='10/02/2026 12:00 PM')]})
        result=capacity_report(reports, {'mode':'tracker'})
        self.assertEqual([r['Completed'] for r in result['daily']], [0,3])
        self.assertEqual(sum(r['Completed'] for r in result['daily']),3)

    def test_completion_date_only_rows_serials_and_missing_date_fallback(self):
        rows=[order('A','Completed and Delivered',completed=str((datetime(2026,10,4,12)-datetime(1899,12,30)).total_seconds()/86400)),
              order('B','Completed and Delivered',completed='invalid'),
              order('C','Completed and Delivered')]
        result=capacity_report(sheet_reports({FULL:rows}), {'mode':'tracker'})
        self.assertEqual([(r['Date'],r['Completed']) for r in result['daily']], [('2026-10-01',2),('2026-10-02',1)])
        self.assertEqual(result['missing_completion_date_count'],2)

    def test_imported_completion_in_next_year_uses_actual_completion_date_in_pr_excel(self):
        rows=[order('A','Completed and Delivered',received='12/31/2026 09:00 AM',completed='01/02/2027 01:00 PM')]
        snapshot=imported_snapshot({'rows':rows,'columns':list(rows[0]),'files':[], 'created':'2026-12-31'})
        frames,report=report_frames(snapshot, {'mode':'excel','capacity_month':'2027-01'})
        self.assertEqual([(r['Date'],r['Received'],r['Completed']) for r in report['monthly']],
                         [('2026-12',1,0),('2027-01',0,1)])
        self.assertEqual(report['month'],'2027-01')
        self.assertEqual(frames['PR Excel'][3][:3],['2027 YTD Total',0,1])
        self.assertEqual([(r['Date'],r['Received'],r['Completed']) for r in report['daily']], [('2027-01-01',0,1)])
        self.assertEqual(report['missing_completion_date_count'],0)

    def test_live_daily_table_uses_current_month_and_keeps_previous_month_totals(self):
        reports=sheet_reports({FULL:[order('A','Awaiting for Clarification',received='08/20/2026 09:00 AM'),
                                   order('B','Assign to ABS',received='09/30/2026 09:00 AM'),
                                   order('C',received='10/01/2026 09:00 AM'),
                                   order('D',received='10/02/2026 09:00 AM')]})
        for mode in ('excel','tracker'):
            report=capacity_report(reports, {'mode':mode,'selected_date':'2026-09-30'})
            self.assertEqual(report['month'],'2026-10')
            self.assertEqual(report['scope_label'],'October 2026')
            self.assertEqual([row['Date'] for row in report['daily']],['2026-10-01','2026-10-02'])
            self.assertEqual([row['Date'] for row in report['monthly']],['2026-08','2026-09','2026-10'])
            self.assertEqual(report['daily'][0]['Rollover Received'],0)
            self.assertEqual(report['monthly'][0]['Received'],1)

    def test_sheet_frames_show_old_months_only_in_summary_and_october_days_in_detail(self):
        rows=[order('A',received='08/20/2026 09:00 AM'),order('B',received='09/30/2026 09:00 AM'),
              order('C',received='10/01/2026 09:00 AM'),order('D',received='10/02/2026 09:00 AM')]
        snapshot=imported_snapshot({'rows':rows,'columns':list(rows[0]),'files':[],'created':'2026-10-15'})
        frames,report=report_frames(snapshot,{'mode':'excel','selected_date':'2026-09-30'})
        values=frames['PR Excel']
        self.assertEqual([row[0] for row in values[1:4]],['2026-08','2026-09','2026-10'])
        self.assertEqual([row[0] for row in values[6:-1]],['2026-10-01','2026-10-02'])
        self.assertEqual(values[-1][1],2)
        self.assertEqual(values[4][1],4)

    def test_default_excel_has_only_october_details_and_explicit_month_export_is_preserved(self):
        rows=[order('A',received='09/30/2026 09:00 AM'),order('B',received='10/01/2026 09:00 AM')]
        snapshot=imported_snapshot({'rows':rows,'columns':list(rows[0]),'files':[],'created':'2026-10-15'})
        with tempfile.TemporaryDirectory() as folder:
            workspace=ReportWorkspace(PreviewStore(Path(folder)/'previews'))
            workspace.save(mode='excel',selected_date='2026-09-30',imported={'rows':rows,'columns':list(rows[0]),'files':[],'created':'2026-10-15'})
            app=Flask(__name__)
            register_report_routes(app,workspace,threading.Lock(),lambda **kwargs:snapshot,lambda:None,lambda:None)
            client=app.test_client()
            for query,expected in (('', '2026-10-01'),('&month=2026-09', '2026-09-30')):
                response=client.get('/api/export/report?sheet=PR%20Excel'+query)
                self.assertEqual(response.status_code,200)
                book=load_workbook(BytesIO(response.data),data_only=True)
                sheet=book['PR Excel']
                self.assertEqual(sheet['A6'].value.date().isoformat(),expected)
                self.assertEqual(sheet['A6'].number_format,'dd-mm-yy')

    def test_completion_duplicate_archive_copy_counted_once(self):
        completed=order('A','Completed and Delivered',completed='10/02/2026 10:00 AM')
        reports={'daily':[{'Date':'2026-10-01','Received':2,'Completed':1,'Clarification':0,'Vendor Pending':0,
            'rows':[dict(order('A'),_month='2026-09'),dict(completed,_month='2026-10')]}], 'monthly':[]}
        days,_=capacity_days(reports)
        self.assertEqual(sum(day['Completed'] for day in days),1)
        self.assertEqual(days[-1]['Date'],'2026-10-02')

    def test_weekend_receipts_completions_and_pending_roll_into_friday_once(self):
        rows=[order('Friday clarification','Awaiting for Clarification',received='10/02/2026'),
              order('Friday vendor','Assign to ABS',received='10/02/2026'),
              order('Saturday','Completed and Delivered',received='10/03/2026',completed='10/03/2026'),
              order('Sunday','Awaiting for Clarification',received='10/04/2026'),
              order('Monday','Completed and Delivered',received='10/05/2026',completed='10/04/2026'),
              order('Tuesday',received='10/06/2026')]
        reports=sheet_reports({FULL:rows})
        original=deepcopy(reports)
        report=capacity_report(reports, {'mode':'tracker'})
        self.assertEqual([(day['Date'],day['Raw Received'],day['Received'],day['Completed']) for day in report['daily']],
                         [('2026-10-02',4,4,2),('2026-10-05',1,1,0),('2026-10-06',1,1,0)])
        self.assertEqual(report['monthly'][0]['Capacity'],2100)
        friday=capacity_details(reports,'2026-10-02')
        groups={group['key']:group['rows'] for group in friday['groups']}
        self.assertEqual(len(groups['received']),4)
        self.assertEqual(len(groups['completed']),2)
        self.assertEqual({row['Source received date'] for row in groups['received']}, {'2026-10-02','2026-10-03','2026-10-04'})
        self.assertEqual({row['Capacity date'] for row in groups['received']}, {'2026-10-02'})
        monday=capacity_details(reports,'2026-10-05')
        self.assertEqual(monday['rollover_received'],0)
        self.assertEqual(len(next(group['rows'] for group in monday['groups'] if group['key']=='received')),1)
        self.assertEqual(reports,original)
        self.assertIn('2026-10-03',[day['Date'] for day in reports['daily']])

    def test_imported_weekend_completion_moves_to_preceding_friday_across_months(self):
        rows=[order('Friday',received='10/30/2026'),
              order('Saturday','Completed and Delivered',received='10/31/2026',completed='11/01/2026'),
              order('Sunday',received='11/01/2026')]
        snapshot=imported_snapshot({'rows':rows,'columns':list(rows[0]),'files':[],'created':'2026-10-31'})
        frames,report=report_frames(snapshot, {'mode':'excel','capacity_month':'2026-10'})
        self.assertEqual([(day['Date'],day['Received'],day['Completed'],day['Capacity']) for day in report['monthly']],
                         [('2026-10',3,1,700)])
        self.assertEqual([day['Date'] for day in report['daily']], ['2026-10-30'])
        self.assertEqual(frames['PR Excel'][4][:3],['2026-10-30',3,1])
        groups={g['key']:g['rows'] for g in capacity_details(snapshot['reports'],'2026-10-30',out_time_only=True)['groups']}
        self.assertEqual({row['In-Time'] for row in groups['received']},{'10/30/2026','10/31/2026','11/01/2026'})
        november=capacity_report(snapshot['reports'],{'mode':'excel','capacity_month':'2026-11'})['daily']
        self.assertEqual(november,[])
        self.assertEqual(len(groups['completed']),1)
        self.assertEqual(groups['completed'][0]['Source completion date'],'2026-11-01')
        self.assertEqual(groups['completed'][0]['Capacity date'],'2026-10-30')
        self.assertEqual(groups['completed'][0]['Out Time'],'11/01/2026')

    def test_weekend_mapping_handles_month_and_year_boundaries(self):
        for original,friday in [('2026-10-03','2026-10-02'),('2026-10-04','2026-10-02'),
                                ('2026-02-01','2026-01-30'),('2022-01-01','2021-12-31'),
                                ('2022-01-02','2021-12-31'),('2026-10-05','2026-10-05')]:
            with self.subTest(original=original):
                self.assertEqual(capacity_date(original),friday)

    def test_november_weekend_completed_orders_count_on_friday_in_api_details_and_export(self):
        from report_workspace import read_report_files
        from test_pdf_report_workspace import excel
        clock=patch('report_workspace.current_capacity_month',return_value='2026-11')
        clock.start()
        self.addCleanup(clock.stop)
        rows=[order('Friday','Completed and Delivered',received='11/03/2026',completed='11/06/2026 03:15 PM'),
              order('Saturday','Completed and Delivered',received='10/30/2026',completed='11/07/2026 05:08 AM'),
              order('Sunday','Completed and Delivered',received='11/03/2026',completed='11/08/2026 09:37 AM'),
              order('Monday','Completed and Delivered',received='11/03/2026',completed='11/09/2026 01:17 AM')]
        imported=read_report_files([('full.xlsx',excel(rows))])
        before=deepcopy(imported)
        with tempfile.TemporaryDirectory() as folder:
            workspace=ReportWorkspace(PreviewStore(Path(folder)/'previews'))
            workspace.save(mode='excel',imported=imported)
            app=Flask(__name__)
            register_report_routes(app,workspace,threading.Lock(),lambda **kwargs:None,lambda:None,lambda:None)
            client=app.test_client()
            report=client.get('/api/capacity-report').json
            self.assertEqual({day['Date']:day['Completed'] for day in report['daily']},
                             {'2026-11-03':0,'2026-11-06':3,'2026-11-09':1})
            self.assertEqual(sum(day['Completed'] for day in report['monthly']),4)
            details=client.get('/api/capacity-report/details?date=2026-11-06').json
            completed=next(group['rows'] for group in details['groups'] if group['key']=='completed')
            self.assertEqual({row['Order Number'] for row in completed},{'Friday','Saturday','Sunday'})
            self.assertEqual({row['Capacity date'] for row in completed},{'2026-11-06'})
            self.assertEqual({row['Source completion date'] for row in completed},
                             {'2026-11-06','2026-11-07','2026-11-08'})
            self.assertEqual(next(row['Out Time'] for row in completed if row['Order Number']=='Saturday'),
                             '11/07/2026 05:08 AM')
            response=client.get('/api/export/report?sheet=PR%20Excel&month=2026-11')
            self.assertEqual(response.status_code,200)
            book=load_workbook(BytesIO(response.data),data_only=True)
            daily={cells[0].value.date().isoformat():cells[2].value for cells in book['PR Excel'].iter_rows()
                   if isinstance(cells[0].value,datetime) and cells[0].number_format=='dd-mm-yy'}
            self.assertEqual(daily,{'2026-11-03':0,'2026-11-06':3,'2026-11-09':1})
            orders = book['Capacity Orders']
            header, *entries = orders.values
            rows = [dict(zip(header, values)) for values in entries]
            completed_rows = [row for row in rows if row['Capacity Status'] == 'Completed']
            saturday = next(row for row in completed_rows if row['Order Number'] == 'Saturday')
            self.assertEqual(saturday['In-Time'], datetime(2026, 10, 30))
            self.assertEqual(saturday['Received Orders'], datetime(2026, 10, 30))
            self.assertEqual(saturday['Out Time'], datetime(2026, 11, 7, 5, 8))
            self.assertEqual([row['Order Number'] for row in rows if row['Order Number'] == 'Saturday'], ['Saturday'])
            self.assertEqual((len(rows), len(completed_rows)), (4, 4))
            book.close()
        self.assertEqual(imported,before)

    def test_api_and_export_use_same_direct_receipt_and_completion_counts(self):
        rows=[order('A','Awaiting for Clarification'),order('B','Assign to ABS'),
              order('C','Completed and Delivered',completed='10/02/2026 10:00 AM'),
              order('D',received='10/02/2026 09:00 AM')]
        snapshot=imported_snapshot({'rows':rows,'columns':list(rows[0]),'files':[], 'created':'2026-10-02'})
        with tempfile.TemporaryDirectory() as folder:
            workspace=ReportWorkspace(PreviewStore(Path(folder)/'previews'))
            workspace.save(mode='excel',imported={'rows':rows,'columns':list(rows[0]),'files':[],'created':'2026-10-02'})
            app=Flask(__name__)
            register_report_routes(app,workspace,threading.Lock(),lambda **kwargs:snapshot,lambda:None,lambda:None)
            client=app.test_client()
            data=client.get('/api/capacity-report').json
            self.assertEqual([(r['Received'],r['Completed']) for r in data['daily']],[(3,0),(1,1)])
            details=client.get('/api/capacity-report/details?date=2026-10-02').json
            completed=next(group for group in details['groups'] if group['key']=='completed')
            self.assertEqual([row['Order Number'] for row in completed['rows']],['C'])
            self.assertIn('preceding Friday',completed['description'])
            month=client.get('/api/capacity-report/details?month=2026-10').json
            self.assertEqual([(r['Received'],r['Completed']) for r in month['daily']],[(3,0),(1,1)])
            book=load_workbook(BytesIO(client.get('/api/export/report?sheet=PR%20Excel').data),data_only=True)
            values=list(book['PR Excel'].values)
            self.assertEqual(values[4][1:3],(3,0))
            self.assertEqual(values[5][1:3],(1,1))
            self.assertEqual(values[6][1:3],(4,1))
            header, *entries = book['Capacity Orders'].values
            rows = [dict(zip(header, values)) for values in entries]
            orders = {row['Order Number']: row for row in rows}
            self.assertEqual(header, ('No', 'Received Orders', 'Date', 'Order Number', 'Product', 'State', 'County',
                                      'Capacity Status', 'In-Time', 'Out Time', 'SLA Expiration', 'Free Site'))
            self.assertEqual(orders['A']['Capacity Status'], 'Clarification')
            self.assertEqual(orders['B']['Capacity Status'], 'Vendor Pending')
            self.assertEqual(orders['D']['Capacity Status'], 'In-House Pending')
            self.assertEqual(orders['C']['Out Time'], datetime(2026, 10, 2, 10))
            self.assertEqual(orders['C']['Received Orders'], datetime(2026, 10, 1))
            self.assertEqual(orders['C']['SLA Expiration'], '10/20/2026 09:00 AM')
            self.assertEqual(sum(row['Capacity Status'] == 'Completed' for row in rows), 1)

    def test_previous_pending_and_later_completions_never_create_new_receipts(self):
        rows=[order('clarification','Awaiting for Clarification'), order('vendor','Assign to ABS'),
              order('in-house'),order('cancelled','Cancelled'),
              order('later','Completed and Delivered',completed='10/05/2026 10:00 AM'),
              order('tomorrow','Completed and Delivered',completed='10/02/2026 10:00 AM'),
              order('new-day-2',received='10/02/2026 09:00 AM'),
              order('new-done','Completed and Delivered',received='10/05/2026 09:00 AM',completed='10/05/2026 11:00 AM')]
        reports=sheet_reports({FULL:rows});original=deepcopy(reports)
        result=capacity_report(reports,{'mode':'tracker'})
        self.assertEqual([(r['Received'],r['Completed'],r['Clarification'],r['Vendor Pending'],r['In-House Pending']) for r in result['daily']],
                         [(6,0,1,1,1),(1,1,0,0,1),(1,2,0,0,0)])
        details=capacity_details(reports,'2026-10-02');groups={g['key']:g['rows'] for g in details['groups']}
        self.assertEqual([r['Order Number'] for r in groups['received']],['new-day-2'])
        self.assertEqual([r['Order Number'] for r in groups['completed']],['tomorrow'])
        self.assertEqual([r['Order Number'] for r in groups['in_house']],['new-day-2'])
        self.assertEqual(set(groups), {'received','completed','clarification','cancelled','vendor','in_house'})
        self.assertEqual(reports,original)

    def test_monthly_and_export_pending_totals_count_source_statuses_once(self):
        rows=[order('clarification','Awaiting for Clarification'),
              order('vendor','Assign to ABS',received='10/02/2026'),order('in-house',received='10/05/2026')]
        snapshot=imported_snapshot({'rows':rows,'columns':list(rows[0]),'files':[],'created':'2026-10-05'})
        frames,report=report_frames(snapshot,{'mode':'excel'})
        self.assertEqual(report['monthly'][0]['Raw Received'],3)
        self.assertEqual([report['monthly'][0][c] for c in ('Clarification','Vendor Pending','In-House Pending')],[1,1,1])
        self.assertEqual(frames['PR Excel'][-1][3:7],[1,0,1,1])
        self.assertEqual(frames['PR Excel'][2][3:7],[1,0,1,1])

    def test_shared_order_numbers_in_separate_imports_keep_independent_receipts_and_completions(self):
        from report_workspace import read_report_files
        from test_pdf_report_workspace import excel
        imported=read_report_files([('full.xlsx',excel([order('shared','Completed and Delivered',completed='10/02/2026')])),
                                   ('co_update.xlsx',excel([order('shared','Awaiting for Clarification'),order('next',received='10/05/2026')]))])
        snapshot=imported_snapshot(imported);saved=deepcopy(imported)
        report=capacity_report(snapshot['reports'],{'mode':'excel'})
        self.assertEqual([(r['Received'],r['Completed']) for r in report['daily']],[(2,0),(0,1),(1,0)])
        groups={g['key']:g['rows'] for g in capacity_details(snapshot['reports'],'2026-10-01',use_report_date=True)['groups']}
        self.assertEqual([r['Source workbook'] for r in groups['clarification']],['co_update.xlsx'])
        self.assertEqual([r['Source workbook'] for r in next(g['rows'] for g in capacity_details(snapshot['reports'],'2026-10-02')['groups'] if g['key']=='completed')],['full.xlsx'])
        self.assertEqual(imported,saved)

    def test_excel_import_counts_completed_status_on_out_time(self):
        from report_workspace import read_report_files
        from test_pdf_report_workspace import excel
        rows=[dict(order('later','  COMPLETED  AND DELIVERED ',received='10/02/2026',completed='11/02/2026'),Date='10/01/2026'),
              dict(order('no-out','Completed and Delivered'),Date='10/01/2026'),
              dict(order('bad-out','Completed and Delivered',completed='invalid'),Date='10/01/2026'),
              dict(order('cancelled','Cancelled',completed='10/01/2026'),Date='10/01/2026'),
              dict(order('pending','Search In Progress',completed='10/01/2026'),Date='10/01/2026',**{'Task Status':'Completed and Delivered'}),
              dict(order('reopened','Completed and Delivered - Reopened'),Date='10/01/2026'),
              dict(order('weekend','Completed and Delivered',completed='10/08/2026'),Date='10/03/2026'),
              dict(order('fallback','Completed and Delivered',received='10/05/2026',completed='10/06/2026'),Date='invalid'),
              dict(order('task-status','',received='10/06/2026',completed='10/07/2026'),Date='10/05/2026',**{'Task Status':'Completed and Delivered'})]
        imported=read_report_files([('full.xlsx',excel(rows))]);saved=deepcopy(imported)
        snapshot=imported_snapshot(imported)
        frames,report=report_frames(snapshot,{'mode':'excel','capacity_month':'2026-10'})
        self.assertEqual([(r['Date'],r['Received'],r['Completed']) for r in report['daily']],
                         [('2026-10-01',6,2),('2026-10-02',1,0),('2026-10-05',2,0),('2026-10-06',0,1),('2026-10-07',0,1),('2026-10-08',0,1)])
        self.assertEqual((report['monthly'][0]['Received'],report['monthly'][0]['Completed']),(9,5))
        self.assertEqual(report['completion_date_basis'],'out_time')
        self.assertEqual(report['missing_completion_date_count'],2)
        self.assertEqual(frames['PR Excel'][-1][1:3],[9,5])
        for day in report['daily']:
            details=capacity_details(snapshot['reports'],day['Date'],out_time_only=True)
            completed=next(g['rows'] for g in details['groups'] if g['key']=='completed')
            self.assertEqual(len(completed),day['Completed'])
        self.assertEqual(imported,saved)

    def test_uploaded_completion_requires_out_time_and_api_export_details_group_weekends(self):
        from report_workspace import read_report_files
        from test_pdf_report_workspace import excel
        rows=[order('prior-month','Completed and Delivered',received='09/30/2026',completed='10/03/2026'),
              dict(order('completed-time-only','Completed and Delivered'),**{'Completed Time':'10/05/2026 10:00 AM'}),
              dict(order('invalid-out','Completed and Delivered',completed='invalid'),**{'Completed Time':'10/06/2026'}),
              order('no-received-date','Completed and Delivered',received='',completed='10/04/2026'),
              order('completed-alias','Completed'),
              dict(order('pending'),**{'Completed Time':'10/05/2026 10:00 AM'}),
              order('source-time','Completed and Delivered',completed='2026-10-03T23:50:00-07:00')]
        imported=read_report_files([('full.xlsx',excel(rows))])
        snapshot=imported_snapshot(imported);before=deepcopy(imported)
        with tempfile.TemporaryDirectory() as folder:
            workspace=ReportWorkspace(PreviewStore(Path(folder)/'previews'))
            workspace.save(mode='excel',imported=imported)
            app=Flask(__name__)
            register_report_routes(app,workspace,threading.Lock(),lambda **kwargs:snapshot,lambda:None,lambda:None)
            client=app.test_client()
            report=client.get('/api/capacity-report').json
            self.assertEqual(report['completion_date_basis'],'out_time')
            self.assertEqual(report['missing_completion_date_count'],3)
            self.assertEqual([(day['Date'],day['Received'],day['Completed']) for day in report['daily']],
                             [('2026-10-01',5,0),('2026-10-02',0,3)])
            self.assertEqual([(day['Date'],day['Completed']) for day in report['monthly']],
                             [('2026-09',0),('2026-10',3)])
            for query,expected in [('date=2026-10-02',{'prior-month','source-time','no-received-date'}),
                                   ('month=2026-10&aggregate=true',{'prior-month','source-time','no-received-date'}),
                                   ('year=2026',{'prior-month','source-time','no-received-date'})]:
                response=client.get('/api/capacity-report/details?'+query)
                self.assertEqual(response.status_code,200,response.json)
                detail=response.json
                completed=next(group['rows'] for group in detail['groups'] if group['key']=='completed')
                self.assertEqual({row['Order Number'] for row in completed},expected)
                self.assertEqual(detail['counts']['Completed'],len(expected))
                self.assertEqual(detail['completion_date_basis'],'out_time')
                self.assertIn('Out Time',detail['columns'])
            export=client.get('/api/export/report?sheet=PR%20Excel')
            self.assertEqual(export.status_code,200)
            book=load_workbook(BytesIO(export.data),data_only=True)
            daily=[(cells[0].value.date().isoformat(),cells[1].value,cells[2].value)
                   for cells in book['PR Excel'].iter_rows()
                   if isinstance(cells[0].value,datetime) and cells[0].number_format=='dd-mm-yy']
            self.assertEqual(daily,[('2026-10-01',5,0),('2026-10-02',0,3)])
        self.assertEqual(imported,before)

    def test_reference_report_totals_sum_daily_values_in_all_six_columns(self):
        reference=[
            ('2026-10-01',319,252,0,9,3,1), ('2026-10-02',454,363,0,4,2,3),
            ('2026-10-05',328,311,1,6,11,4), ('2026-10-06',293,302,2,2,9,0),
            ('2026-10-07',432,387,1,3,14,2), ('2026-10-08',369,372,0,7,8,11),
            ('2026-10-09',276,405,4,5,13,8), ('2026-10-12',152,228,3,3,6,5),
            ('2026-10-13',252,217,41,0,9,59)]
        columns=['Date','Received','Completed','Clarification','Cancelled','Vendor Pending','In-House Pending']
        reports={'daily':[dict(zip(columns, values)) for values in reference], 'monthly':[]}
        report=capacity_report(reports,{'mode':'excel'})
        self.assertEqual([report['monthly'][0][c] for c in columns[1:]], [2875,2837,52,39,75,93])
        self.assertEqual(report['monthly'][0]['Capacity'],6300)
        self.assertEqual([r['Received'] for r in report['daily']], [r[1] for r in reference])

    def test_capacity_publication_changes_only_pr_excel_and_keeps_chart_style(self):
        from report_workspace import publish_reports
        from test_pdf_report_workspace import ReportBook
        book=ReportBook()
        untouched=book.add('Other report',[{'Order Number':'unchanged','Status':'Cancelled'}])
        retired=book.add('Daily Orders',[{'Order Number':'keep-this-tab'}])
        before=deepcopy(untouched.values)
        retired_values=deepcopy(retired.values)
        snapshot=imported_snapshot({'rows':[order('A'),order('B',received='10/02/2026')],
                                   'columns':list(order('A')),'files':[],'created':'2026-10-02'})
        with tempfile.TemporaryDirectory() as root:
            result=publish_reports(book,snapshot,{'mode':'excel'},root,only_titles={'PR Excel'})
            self.assertEqual(result['tabs'],['PR Excel'])
            pr=book.worksheet('PR Excel');chart=book.charts[pr.id][0]
            chart['spec']['basicChart']['series'][0]['color']={'red':.1,'green':.2,'blue':.3}
            chart['position']['overlayPosition']['widthPixels']=777
            original=deepcopy(chart)
            with patch.object(book,'batch_update',wraps=book.batch_update) as publication:
                publish_reports(book,snapshot,{'mode':'excel'},root,only_titles={'PR Excel'})
            requests=publication.call_args.args[0]['requests']
            self.assertFalse(any('userEnteredFormat' in str(request) or 'ConditionalFormatRule' in str(request)
                                 for request in requests))
        self.assertEqual(book.worksheet('Other report').values,before)
        self.assertEqual(book.worksheet('Daily Orders').id,retired.id)
        self.assertEqual(book.worksheet('Daily Orders').values,retired_values)
        self.assertEqual(chart['position'],original['position'])
        self.assertEqual(chart['spec']['basicChart']['series'][0]['color'],original['spec']['basicChart']['series'][0]['color'])


if __name__=='__main__':
    unittest.main()
