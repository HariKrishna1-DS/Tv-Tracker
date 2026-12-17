from pathlib import Path
from copy import copy
from datetime import datetime
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from openpyxl import Workbook, load_workbook
from production_export import plan, proceed, discover, google_row, read_completion_report
from io import BytesIO


class ProductionExportTests(unittest.TestCase):
    def setUp(self):
        self.temp=TemporaryDirectory()
        self.root=Path(self.temp.name)
        self.files={}
        for kind,title,product in [('full','Full Search','Full Title'),('co','C-O and Update','Update')]:
            p=self.root/f'TV Search Production Report {title} - November 2026.xlsx'
            w=Workbook();s=w.active
            s.append(['No','Date','Order number','State','County','Online/Gorund','Product','Status','SLA','Comments','Assignee','SLA Expiration','SLA'])
            s.append([1,'11/1/2026',kind+'-old','NJ','Ocean','Online',product,'Completed and delivered'])
            w.create_sheet('Escalations').append(['Keep this history'])
            w.save(p);w.close();self.files[kind]=p
        self.report={'preview_id':1,'preview_name':'preview1','rows':[
            {'Order Number':'full-old','Product':'Full Title','Status':'SearchFix'},
            {'Order Number':'new-full','Product':'Full Title','Status':'Search In Progress','St':'NJ','County':'Ocean','Online/ Ground':'Online','SLA Expiration':'11/12/2026 1:00 PM'},
            {'Order Number':'new-co','Product':'Update','Status':'Assign to ABS','Comment':'=not a formula'},
            {'Order Number':'new-co','Product':'Update','Status':'Assign to ABS'}], 'excluded_rows':[]}

    def test_empty_new_order_selection_and_stale_ids(self):
        info, result = plan(self.root, self.report, selected_new_orders={'full': []})
        self.assertEqual(info['full']['additions'], [])
        self.assertEqual(len(info['co']['additions']), 1)
        self.assertEqual(sum(item['missing'] for item in result['candidate_reports']), 2)
        for invalid in ({'co':['new-full']}, {'report':[]}, {'co':'new-co'}, {'co':['missing']}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                plan(self.root, self.report, selected_new_orders=invalid)

    def test_status_changes_use_sla_compare_snapshot(self):
        book=load_workbook(self.files['full']);book.active.cell(2,8).value='Assign to ABS';book.save(self.files['full']);book.close()
        snapshot=[{'order_number':'full-old','status':'Assign to ABS','product':'Full Title'}]
        info,result=plan(self.root,self.report,comparison_rows=snapshot)
        full=next(r for r in result['reports'] if r['kind']=='full')
        self.assertEqual(full['status_changed'],1)
        self.assertEqual(full['changed_orders'][0]['PreviousStatus'],'Assign to ABS')
        self.assertEqual(full['changed_orders'][0]['Status'],'SearchFix')
        proceed(info,self.root/'changed-export')
        book=load_workbook(self.files['full'])
        self.assertEqual(book.active.cell(2,8).value,'SearchFix')
        book.close()

    def test_shared_workbook_path_checks_and_updates_only_that_workbook(self):
        from flask import Flask
        from types import SimpleNamespace
        from production_export import register_production_export

        source = self.root / 'TV Search Production Report - November 2026.xlsx'
        book = Workbook()
        book.active.append(['Order Number', 'Product', 'Status', 'County'])
        book.active.append(['full-old', 'Full Title', 'Workbook custom label', 'Workbook county'])
        book.active.append(['workbook-only', 'Full Title', 'QC in Progress', 'Workbook county'])
        book.save(source)
        book.close()
        self.report['rows'][0].update(Status='SearchFix', County='Queue county', **{'SLA Category': 'Today SLA'})
        original = source.read_bytes()
        siblings = {path: path.read_bytes() for path in self.files.values()}
        stale = [{'order_number': 'full-old', 'product': 'Full Title', 'status': 'SearchFix'}]
        settings = {'sla_comparison_report': {'rows': stale}}
        store = SimpleNamespace(root=self.root / 'previews', list=lambda: [{'id': 1}])
        workspace = SimpleNamespace(store=store, read=lambda: settings, save=lambda **values: settings.update(values))
        app = Flask(__name__)
        register_production_export(app, workspace, lambda _: self.report)
        client = app.test_client()
        body = {'folder': str(source), 'preview_id': 1, 'shared_report_path': True}

        check = client.post('/api/production-report/check', json=body)
        self.assertEqual(check.status_code, 200, check.json)
        self.assertEqual([report['name'] for report in check.json['reports']], [source.name])
        self.assertEqual(check.json['unresolved'], [])
        self.assertEqual(check.json['reports'][0]['status_changed'], 1)
        self.assertEqual(check.json['reports'][0]['changed_orders'][0]['PreviousStatus'], 'Workbook custom label')
        self.assertEqual(check.json['reports'][0]['changed_orders'][0]['Status'], 'SearchFix')
        self.assertEqual([row['Order Number'] for row in check.json['rows']], ['full-old', 'workbook-only'])
        matched, unmatched = check.json['rows']
        self.assertEqual(matched['Status'], 'SearchFix')
        self.assertEqual(matched['SLA Category'], 'Today SLA')
        self.assertEqual(matched['County'], 'Workbook county')
        self.assertEqual(matched['Workbook Status'], 'Workbook custom label')
        self.assertEqual(unmatched['Status'], '')
        self.assertEqual(unmatched['Workbook Status'], 'QC in Progress')
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(discover(self.root, single_report=True), {'report': source})

        applied = client.post('/api/production-report/proceed', json={**body, 'fingerprint': check.json['fingerprint']})
        self.assertEqual(applied.status_code, 200, applied.json)
        downloads = applied.json['downloads']
        self.assertEqual([file['name'] for file in downloads], [source.name])
        updated = source.read_bytes()
        self.assertNotEqual(updated, original)
        with client.get(downloads[0]['url']) as download:
            self.assertEqual(download.data, updated)
        revert = client.post('/api/production-report/revert', json={**body, 'token': applied.json['revert']['token']})
        self.assertEqual(revert.status_code, 200, revert.json)
        self.assertEqual(source.read_bytes(), original)
        for path, content in siblings.items():
            self.assertEqual(path.read_bytes(), content)

    def test_product_conflict_times_update_each_matching_workbook_row(self):
        for path in self.files.values():
            book = load_workbook(path)
            book.active.cell(1, 14, 'Out Time')
            book.active.cell(2, 3, 'shared-order')
            book.save(path)
            book.close()
        options = {'new_orders': False, 'status_changes': False, 'completion_times': True}
        times = {'shared-order': {'fulltitle': '2026-11-14T02:53:35', 'update': '2026-11-13T17:25:11'}}
        info, _ = plan(self.root, self.report, comparison_rows=[], completion_times={},
                       export_options=options, product_completion_times=times)
        proceed(info, self.root/'product-conflict-export', options)
        for kind, timestamp in [('full', '2026-11-14T02:53:35'), ('co', '2026-11-13T17:25:11')]:
            book = load_workbook(self.files[kind])
            self.assertEqual(book.active.cell(2, 14).value, datetime.fromisoformat(timestamp))
            book.close()

    def test_export_switches_apply_only_enabled_categories_and_leave_others_for_later(self):
        for kind,path in self.files.items():
            book=load_workbook(path)
            book.active.cell(1,14,'Out Time')
            if kind=='co': book.active.cell(2,8,'Assign to ABS')
            book.save(path);book.close()
        self.report['rows'].append({'Order Number':'co-old','Product':'Update','Status':'SearchFix'})
        self.report['summary']=[{'Status':'Assign to ABS'},{'Status':'SearchFix'},{'Status':'Search In Progress'}]
        snapshot=[{'order_number':'co-old','status':'Assign to ABS','product':'Update'}]
        originals={kind:path.read_bytes() for kind,path in self.files.items()}
        times={'full-old':'2026-11-11T06:19:29'}
        fingerprints=set()
        for mask in range(1,8):
            options=dict(new_orders=bool(mask&1),status_changes=bool(mask&2),completion_times=bool(mask&4))
            with self.subTest(options=options):
                for kind,path in self.files.items():path.write_bytes(originals[kind])
                info,result=plan(self.root,self.report,comparison_rows=snapshot,completion_times=times,export_options=options)
                fingerprints.add(result['fingerprint'])
                self.assertEqual(sum(r['missing'] for r in result['candidate_reports']),2)
                self.assertEqual(sum(r['status_changed'] for r in result['candidate_reports']),1)
                self.assertEqual(sum(r['completion_count'] for r in result['candidate_reports']),1)
                self.assertEqual(sum(r['missing'] for r in result['reports']),2 if options['new_orders'] else 0)
                self.assertEqual(sum(r['status_changed'] for r in result['reports']),int(options['status_changes']))
                self.assertEqual(sum(r['completion_count'] for r in result['reports']),int(options['completion_times']))
                proceed(info,self.root/f'options-{mask}')
                for kind,path in self.files.items():
                    book=load_workbook(path);sheet=book.active
                    self.assertEqual(sheet.max_row,3 if options['new_orders'] else 2)
                    if kind=='co': self.assertEqual(sheet.cell(2,8).value,'SearchFix' if options['status_changes'] else 'Assign to ABS')
                    if kind=='full': self.assertEqual(sheet.cell(2,14).value,datetime(2026,11,11,6,19,29) if options['completion_times'] else None)
                    book.close()
                _,later=plan(self.root,self.report,comparison_rows=snapshot,completion_times=times)
                self.assertEqual(sum(r['missing'] for r in later['reports']),0 if options['new_orders'] else 2)
                self.assertEqual(sum(r['completion_count'] for r in later['reports']),0 if options['completion_times'] else 1)
        self.assertEqual(len(fingerprints),7)

    def test_completion_only_ignores_unknown_product_routing_and_rejects_invalid_options(self):
        self.report['rows'].append({'Order Number':'unknown','Product':'Unknown product','Status':'SearchFix'})
        _,result=plan(self.root,self.report,export_options={'new_orders':False,'status_changes':False})
        self.assertEqual(result['unresolved'],[])
        for options in ({'new_orders':False,'status_changes':False,'completion_times':False},{'new_orders':'false'},{'unknown':True},[]):
            with self.subTest(options=options):
                with self.assertRaises(ValueError):plan(self.root,self.report,export_options=options)

    def test_status_changes_exclude_production_only_labels(self):
        self.report['summary']=[{'Status':'Assign to ABS'},{'Status':'Search In Progress'},
                                {'Status':'Awaiting for Clarification'},{'Status':'SearchFix'}]
        snapshot=[{'order_number':'full-old','status':'QC in Progress','product':'Full Title'}]
        info,result=plan(self.root,self.report,comparison_rows=snapshot)
        self.assertEqual(sum(file['status_changed'] for file in result['reports']),0)
        proceed(info,self.root/'excluded-qc')
        book=load_workbook(self.files['full'])
        self.assertEqual(book.active.cell(2,8).value,'Completed and delivered')
        book.close()

    def test_status_changes_take_queue_value_for_shared_statuses_only(self):
        book=load_workbook(self.files['full']);book.active.cell(2,8).value='Search In Progress';book.save(self.files['full']);book.close()
        self.report['rows'][0]['Status']='Assign to ABS'
        self.report['summary']=[{'Status':'Assign to ABS'},{'Status':'Search In Progress'}]
        snapshot=[{'order_number':'full-old','status':'Search in Progress','product':'Full Title'}]
        info,result=plan(self.root,self.report,comparison_rows=snapshot)
        full=next(file for file in result['reports'] if file['kind']=='full')
        self.assertEqual(full['status_changed'],1)
        self.assertEqual(full['changed_orders'][0]['Status'],'Assign to ABS')
        self.assertEqual(full['changed_orders'][0]['PreviousStatus'],'Search In Progress')
        proceed(info,self.root/'shared-status')
        book=load_workbook(self.files['full'])
        self.assertEqual(book.active.cell(2,8).value,'Assign to ABS')
        book.close()

    def test_selected_summary_is_authoritative_over_excluded_statuses(self):
        self.report['summary']=[{'Status':'Assign to ABS'},{'Status':'Search In Progress'}]
        snapshot=[{'order_number':'full-old','status':'Assign to ABS','product':'Full Title'}]
        _,result=plan(self.root,self.report,comparison_rows=snapshot)
        # SearchFix is in raw rows, but not in this selected summary.
        self.assertEqual(sum(file['status_changed'] for file in result['reports']),0)

    def tearDown(self): self.temp.cleanup()

    def test_completion_upload_duplicates_and_invalid_times(self):
        book=Workbook();sheet=book.active
        sheet.append(['Order Number','Completed Time (hours)'])
        for row in [('A','11/11/2026 6:19:29 AM'),('A','11/11/2026 6:19:29 AM'),
                    ('B','11/11/2026 6:00 AM'),('B','11/12/2026 6:00 AM'),('C',3.98),('D','invalid')]:sheet.append(row)
        stream=BytesIO();book.save(stream);book.close()
        times,conflicts=read_completion_report(stream.getvalue())
        self.assertEqual(times,{'a':'2026-11-11T06:19:29'})
        self.assertEqual(conflicts,1)

    def test_completed_tv_only_matches_uploaded_orders_and_updates_both_reports_with_revert(self):
        from production_export import revert_checkpoint, revert_excel
        for kind,path in self.files.items():
            book=load_workbook(path);sheet=book.active
            sheet.cell(1,14,'Out Time')
            sheet.cell(2,8,'Need to assign ABS' if kind=='co' else 'QC in Progress')
            sheet.append([2,None,'unmatched',None,None,None,'Update','Search In Progress'])
            book.save(path);book.close()
        before={kind:path.read_bytes() for kind,path in self.files.items()}
        times={'full-old':'2026-11-07T08:30:00','co-old':'2026-11-08T15:45:00','not-in-production':'2026-11-06'}
        options=dict(new_orders=False,status_changes=False,completion_times=False,completed_tv=True)
        info,result=plan(self.root,self.report,completion_times=times,export_options=options)
        self.assertEqual([r['completed_tv_count'] for r in result['reports']],[1,1])
        self.assertEqual(sum(r['missing']+r['status_changed']+r['completion_count'] for r in result['reports']),0)
        self.assertEqual({kind:path.read_bytes() for kind,path in self.files.items()},before)
        output=self.root/'exports'/('c'*32)
        proceed(info,output,options)
        for kind,path in self.files.items():
            book=load_workbook(path);sheet=book.active
            self.assertEqual(sheet.cell(2,8).value,'Completed and Delivered')
            self.assertEqual(sheet.cell(2,14).value,datetime(2026,11,7,8,30) if kind=='full' else datetime(2026,11,8,15,45))
            self.assertEqual(sheet.cell(3,8).value,'Search In Progress')
            self.assertEqual(sheet.max_row,3)
            book.close()
        _,after=plan(self.root,self.report,completion_times=times,export_options=options)
        self.assertEqual(sum(r['completed_tv_count'] for r in after['reports']),0)
        (output/'files.json').write_text(__import__('json').dumps({k:p.name for k,p in self.files.items()}))
        revert_excel(revert_checkpoint(self.root,self.root/'exports'))
        self.assertEqual({kind:path.read_bytes() for kind,path in self.files.items()},before)

    def test_completed_tv_off_keeps_candidate_rows_without_writing_them(self):
        book=load_workbook(self.files['co']);book.active.cell(1,14,'Out Time');book.save(self.files['co']);book.close()
        path=self.files['full'];book=load_workbook(path)
        book.active.cell(1,14,'Out Time');book.active.cell(2,8,'Typing in Progress')
        book.active.cell(2,14,datetime(2026,11,5,10))
        book.save(path);book.close()
        times={'full-old':'2026-11-07T08:30:00'}
        options=dict(new_orders=False,status_changes=False,completion_times=True,completed_tv=False)
        info,result=plan(self.root,self.report,completion_times=times,export_options=options)
        self.assertEqual(sum(r['completed_tv_count'] for r in result['candidate_reports']),1)
        self.assertEqual(sum(r['completed_tv_count'] for r in result['reports']),0)
        self.assertEqual(info['full']['completed_tv_updates'],[])
        proceed(info,self.root/'tv-disabled',options)
        book=load_workbook(path)
        self.assertEqual(book.active.cell(2,8).value,'Typing in Progress')
        self.assertEqual(book.active.cell(2,14).value,datetime(2026,11,5,10));book.close()
        options['completed_tv']=True
        info,_=plan(self.root,self.report,completion_times=times,export_options=options)
        self.assertEqual(info['full']['completed_tv_updates'][0]['Out Time'],'2026-11-07T08:30:00')
        proceed(info,self.root/'tv-enabled',options)
        book=load_workbook(path)
        self.assertEqual(book.active.cell(2,8).value,'Completed and Delivered')
        self.assertEqual(book.active.cell(2,14).value,datetime(2026,11,7,8,30));book.close()

    def test_weekend_upload_dates_are_exact_and_legacy_dates_are_corrected(self):
        from report_workspace import read_report_files, imported_snapshot, capacity_report
        from production_export import revert_checkpoint, revert_excel
        for kind,path in self.files.items():
            book=load_workbook(path);sheet=book.active
            sheet.cell(1,14,'Out Time')
            if kind=='co': sheet.cell(2,14,'07-11-2026')
            book.save(path);book.close()
        before={kind:path.read_bytes() for kind,path in self.files.items()}
        options=dict(new_orders=False,status_changes=False,completion_times=True)
        info,result=plan(self.root,self.report,completion_times={'full-old':'2026-11-08T17:23:41'},export_options=options)
        self.assertEqual(sum(r['completion_count'] for r in result['reports']),2)
        self.assertEqual(info['co']['completion_updates'][0]['Previous Out Time'],'07-11-2026')
        self.assertEqual(info['co']['completion_updates'][0]['Out Time'],'2026-11-06T00:00:00')
        output=self.root/'exports'/('b'*32)
        proceed(info,output)
        for kind,path in self.files.items():
            book=load_workbook(path)
            self.assertEqual(book.active.cell(2,14).value,datetime(2026,11,8,17,23,41) if kind=='full' else datetime(2026,11,6))
            book.close()
        imported=read_report_files([(p.name,p.read_bytes()) for p in self.files.values()])
        report=capacity_report(imported_snapshot(imported)['reports'],{'mode':'excel','capacity_month':'2026-11'})
        # Capacity Report still groups weekend completions under Friday.
        self.assertEqual([(r['Date'],r['Completed']) for r in report['daily'] if r['Completed']],[('2026-11-06',2)])
        _,again=plan(self.root,self.report,completion_times={},export_options=options)
        self.assertEqual(sum(r['completion_count'] for r in again['reports']),0)
        (output/'files.json').write_text(__import__('json').dumps({k:p.name for k,p in self.files.items()}))
        revert_excel(revert_checkpoint(self.root,self.root/'exports'))
        self.assertEqual({kind:path.read_bytes() for kind,path in self.files.items()},before)

    def test_weekend_corrections_respect_switch_and_preserve_weekday_and_active_orders(self):
        for kind,path in self.files.items():
            book=load_workbook(path);sheet=book.active
            sheet.cell(1,14,'Out Time');sheet.cell(2,14,datetime(2026,11,7,9,30))
            if kind=='co': sheet.cell(2,8,'Search In Progress')
            sheet.append([2,None,'weekday',None,None,None,'Update','Completed and delivered'])
            sheet.cell(3,14,'06-11-2026')
            book.save(path);book.close()
        options=dict(new_orders=False,status_changes=True,completion_times=False)
        info,result=plan(self.root,self.report,export_options=options)
        self.assertEqual(sum(r['completion_count'] for r in result['candidate_reports']),1)
        self.assertEqual(sum(r['completion_count'] for r in result['reports']),0)
        proceed(info,self.root/'disabled-weekend')
        for path in self.files.values():
            book=load_workbook(path)
            self.assertEqual(book.active.cell(2,14).value,datetime(2026,11,7,9,30))
            self.assertEqual(book.active.cell(3,14).value,'06-11-2026')
            book.close()

    def test_weekend_completion_boundaries_and_stale_plan(self):
        from production_export import friday_completion, append_rows
        for value,expected in [('01-11-2026','2026-10-30'),('02-01-2027','2027-01-01'),('03-01-2027','2027-01-01')]:
            self.assertEqual(friday_completion(value).date().isoformat(),expected)
        path=self.files['full'];book=load_workbook(path)
        book.active.cell(1,14,'Out Time');book.active.cell(2,14,'08-11-2026')
        book.save(path);book.close()
        info,_=plan(self.root,self.report)
        updates=info['full']['completion_updates']
        book=load_workbook(path);book.active.cell(2,14,'09-11-2026');book.save(path);book.close()
        with self.assertRaisesRegex(ValueError,'Out Time changed'):
            append_rows(path,[],completion_updates=updates)

    def test_completion_times_update_matched_completed_rows_and_revert(self):
        from production_export import revert_checkpoint,revert_excel
        for kind,path in self.files.items():
            book=load_workbook(path);sheet=book.active
            sheet.cell(1,14,'Out Time')
            if kind=='co':sheet.cell(2,14,'12-11-2026')
            sheet.append([2,None,'active',None,None,None,'Full Title','Search In Progress'])
            book.save(path);book.close()
        before={kind:path.read_bytes() for kind,path in self.files.items()}
        times={'full-old':'2026-11-11T06:19:29','co-old':'2026-11-11T06:19:29','active':'2026-11-11T06:19:29'}
        info,result=plan(self.root,self.report,completion_times=times)
        self.assertEqual(info['full']['completion_updates'][0]['Order Number'],'full-old')
        self.assertEqual(info['co']['completion_updates'][0]['Order Number'],'co-old')
        _,without=plan(self.root,self.report)
        self.assertNotEqual(result['fingerprint'],without['fingerprint'])
        output=self.root/'exports'/('a'*32)
        proceed(info,output)
        for kind,path in self.files.items():
            book=load_workbook(path);sheet=book.active
            self.assertEqual(sheet.cell(2,14).value,datetime(2026,11,11,6,19,29))
            self.assertIsNone(sheet.cell(3,14).value)
            book.close()
        (output/'files.json').write_text(__import__('json').dumps({k:p.name for k,p in self.files.items()}))
        revert_excel(revert_checkpoint(self.root,self.root/'exports'))
        self.assertEqual({kind:path.read_bytes() for kind,path in self.files.items()},before)

    def test_planned_status_selection_is_staged_and_applied_on_proceed(self):
        book=load_workbook(self.files['full']);book.active.cell(2,8).value='Assign to ABS';book.save(self.files['full']);book.close()
        original=self.files['full'].read_bytes()
        snapshot=[{'order_number':'full-old','status':'Assign to ABS','product':'Full Title'}]
        _,before=plan(self.root,self.report,comparison_rows=snapshot)
        overrides={'full-old':'Awaiting for Clarification','new-co':'Typing in Progress'}
        info,result=plan(self.root,self.report,comparison_rows=snapshot,status_overrides=overrides)
        self.assertNotEqual(result['fingerprint'],before['fingerprint'])
        self.assertEqual(self.files['full'].read_bytes(),original)
        self.assertEqual(self.report['rows'][0]['Status'],'SearchFix')
        self.assertEqual(info['full']['changes'][0]['Status'],'Awaiting for Clarification')
        proceed(info,self.root/'status-selections')
        book=load_workbook(self.files['full']);self.assertEqual(book.active.cell(2,8).value,'Awaiting for Clarification');book.close()
        book=load_workbook(self.files['co']);self.assertEqual(book.active.cell(3,8).value,'Typing in Progress');book.close()

    def test_override_cannot_reopen_protected_or_unlisted_order(self):
        for overrides in ({'full-old':'Search In Progress'},{'not-listed':'SearchFix'},{'new-co':''},{'new-co':'x'*257}):
            with self.subTest(overrides=overrides):
                with self.assertRaises(ValueError):plan(self.root,self.report,status_overrides=overrides)

    def test_completed_destination_is_protected_even_when_saved_comparison_is_active(self):
        snapshot=[{'order_number':'full-old','status':'Assign to ABS','product':'Full Title'}]
        for status in ('Completed and delivered',' COMPLETED AND DELIVERED ','Completed & Delivered','Completed'):
            with self.subTest(status=status):
                book=load_workbook(self.files['full']);book.active.cell(2,8).value=status;book.save(self.files['full']);book.close()
                info,result=plan(self.root,self.report,comparison_rows=snapshot)
                self.assertEqual(next(file for file in result['reports'] if file['kind']=='full')['changed_orders'],[])
                self.assertEqual(info['full']['changes'],[])

    def test_writer_never_overwrites_completed_destination_from_supplied_changes(self):
        from production_export import append_rows
        from io import BytesIO
        book=load_workbook(self.files['full'])
        # Duplicate order occurrences must not allow the completed row to reopen.
        book.active.append([2,'11/1/2026','full-old','NJ','Ocean','Online','Full Title','Assign to ABS'])
        book.save(self.files['full']);book.close()
        stream=append_rows(self.files['full'],[],[{'Order Number':'full-old','Status':'Search In Progress'}])
        book=load_workbook(BytesIO(stream))
        self.assertEqual(book.active.cell(2,8).value,'Completed and delivered')
        self.assertEqual(book.active.cell(3,8).value,'Assign to ABS')
        book.close()

    def test_need_to_assign_orders_are_excluded_from_status_change_plan(self):
        snapshot=[{'order_number':'full-old','status':'Assign to ABS','product':'Full Title'}]
        for status in ('Need to Assign','Need to assign ABS','  NEED TO ASSIGN ABS  '):
            with self.subTest(status=status):
                book=load_workbook(self.files['full']);book.active.cell(2,8).value=status;book.save(self.files['full']);book.close()
                info,result=plan(self.root,self.report,comparison_rows=snapshot)
                self.assertEqual(next(file for file in result['reports'] if file['kind']=='full')['status_changed'],0)
                self.assertEqual(info['full']['changes'],[])

    def test_writer_preserves_need_to_assign_even_with_explicit_update(self):
        from production_export import append_rows
        from io import BytesIO
        book=load_workbook(self.files['full']);book.active.cell(2,8).value='Need to assign ABS';book.save(self.files['full']);book.close()
        data=append_rows(self.files['full'],[],[{'Order Number':'full-old','Status':'Search In Progress'}])
        book=load_workbook(BytesIO(data))
        self.assertEqual(book.active.cell(2,8).value,'Need to assign ABS')
        book.close()

    def test_routes_append_preserves_existing_and_is_idempotent(self):
        info,result=plan(self.root,self.report)
        self.assertEqual([r['missing'] for r in result['reports']],[1,1])
        backups=proceed(info,self.root/'exports'/'one')
        self.assertEqual(len(backups),2)
        for kind,p in self.files.items():
            w=load_workbook(p);s=w.active
            self.assertEqual(s.cell(2,8).value,'Completed and delivered')
            self.assertEqual(s.cell(3,3).value,'new-'+kind)
            self.assertEqual(s.cell(3,1).value,2)
            self.assertEqual(w['Escalations']['A1'].value,'Keep this history')
            if kind=='co':self.assertIsNone(s.cell(3,10).value)
            else:
                self.assertEqual(s.cell(3,9).value,datetime(2026,11,12))
                self.assertEqual(s.cell(3,9).number_format,'dd/mm/yyyy')
                self.assertEqual(s.cell(3,12).value,datetime(2026,11,12,13))
                self.assertEqual(s.cell(3,12).number_format,'mm/dd/yyyy hh:mm:ss AM/PM')
                self.assertEqual(s.cell(3,10).value,'New Order')
                self.assertIsNone(s.cell(3,13).value)
            w.close()
        _,again=plan(self.root,self.report)
        self.assertEqual(sum(r['missing'] for r in again['reports']),0)
        self.assertEqual(sum(r['status_changed'] for r in again['reports']),0)

    def test_unfamiliar_products_require_explicit_route(self):
        self.report['rows'].append({'Order Number':'unknown','Product':'Custom Unmapped Product','Status':'SearchFix'})
        _,result=plan(self.root,self.report)
        self.assertEqual(result['unresolved'],['Custom Unmapped Product'])
        info,result=plan(self.root,self.report,{'Custom Unmapped Product':'co'})
        self.assertEqual(result['unresolved'],[])
        self.assertEqual(len(info['co']['additions']),2)

    def test_listed_products_default_to_co_including_truncated_and_full_labels(self):
        products=['Attorney Appro..','Bulk Two Owner','ClientReview','Home Builder L..','Home Builder U..','Home Builder Update',
            'New Owner','Quality Contro..','REO Full Title','Update Legal &..',
            'Attorney Approval','Home Builder Loan','Quality Control','Update Legal & Vesting']
        self.report['rows'] += [{'Order Number':f'co-extra-{index}','Product':product,'Status':'SearchFix'}
            for index,product in enumerate(products)]
        before={kind:path.read_bytes() for kind,path in self.files.items()}
        info,result=plan(self.root,self.report)
        self.assertEqual(result['unresolved'],[])
        self.assertEqual({row['Order Number'] for row in info['co']['additions']},
            {'new-co'} | {f'co-extra-{index}' for index in range(len(products))})
        self.assertEqual(len(info['full']['additions']),1)
        for kind,path in self.files.items():self.assertEqual(path.read_bytes(),before[kind])

    def test_explicit_product_override_still_wins(self):
        self.report['rows'].append({'Order Number':'client-review','Product':'ClientReview','Status':'SearchFix'})
        info,result=plan(self.root,self.report,{'ClientReview':'full'})
        self.assertEqual(result['unresolved'],[])
        self.assertIn('client-review',{row['Order Number'] for row in info['full']['additions']})

    def test_report_popup_orders_only_include_missing_rows_for_that_destination(self):
        info,result=plan(self.root,self.report)
        reports={item['kind']:item for item in result['reports']}
        self.assertEqual([row['Order Number'] for row in reports['full']['orders']],['new-full'])
        self.assertEqual([row['Order Number'] for row in reports['co']['orders']],['new-co'])
        for item in reports.values():self.assertEqual(len(item['orders']),item['missing'])
        self.assertNotIn('full-old',[row['Order Number'] for item in reports.values() for row in item['orders']])

    def test_proceed_omits_source_comments_and_keeps_real_excel_expiration(self):
        raw=self.report['rows'][2]
        raw['Comment']='Outbound correspondence created; ID=7968..'
        raw['ETA Comments']='ETA: Hello Team.&lt;br&gt;Please be informed that we requested the abstractor for review.&lt;br&gt;We will complete this order ASAP.'
        raw['SLA Expiration']='2026-11-09 23:07:11.312920'
        original=load_workbook(self.files['co'])
        original.active['J2']='="Existing note"'
        old_values=[cell.value for cell in original.active[2]]
        original.active['L2'].number_format='m/d/yyyy h:mm:ss AM/PM'
        original.save(self.files['co']);original.close()
        info,result=plan(self.root,self.report)
        self.assertEqual(info['co']['additions'][0]['Comments'],'')
        proceed(info,self.root/'exports'/'comments-date')
        book=load_workbook(self.files['co']);sheet=book.active
        self.assertEqual([cell.value for cell in sheet[2]],old_values)
        self.assertIsNone(sheet['J3'].value)
        self.assertEqual(copy(sheet['J3'].alignment),copy(sheet['J2'].alignment))
        self.assertEqual(copy(sheet['J3'].font),copy(sheet['J2'].font))
        self.assertEqual(sheet.row_dimensions[3].height,sheet.row_dimensions[2].height or sheet.sheet_format.defaultRowHeight)
        self.assertIsInstance(sheet['L3'].value,datetime)
        self.assertEqual(sheet['L3'].value.strftime('%m/%d/%Y %I:%M:%S %p'),'11/09/2026 11:07:11 PM')
        self.assertEqual(sheet['L3'].number_format,'mm/dd/yyyy hh:mm:ss AM/PM')
        self.assertEqual(sheet['I3'].value,datetime(2026,11,9))
        self.assertEqual(sheet['I3'].number_format,'dd/mm/yyyy')
        self.assertIsNone(sheet['M3'].value)
        book.close()

    def test_append_matches_normal_row_style_instead_of_enlarged_recent_rows(self):
        path=self.files['co']
        book=load_workbook(path);sheet=book.active
        from copy import copy
        from openpyxl.styles import Font
        sheet.row_dimensions[2].height=12
        for cell in sheet[2]:cell.font=Font(name='Calibri',size=10)
        sheet['B2'].number_format='dd-mm-yyyy'
        for r in (3,4):
            for c in range(1,sheet.max_column+1):sheet.cell(r,c)._style=copy(sheet.cell(2,c)._style)
            sheet.cell(r,3).value=f'older-{r}'
            sheet.cell(r,7).value='Update'
        sheet.row_dimensions[3].height=12
        sheet.row_dimensions[4].height=54
        book.save(path);book.close()
        self.report['rows'][2]['Arrival Date']='2026-11-10'
        info,_=plan(self.root,self.report)
        proceed(info,self.root/'exports'/'style-match')
        book=load_workbook(path);sheet=book.active
        self.assertEqual(sheet.row_dimensions[5].height,12)
        self.assertEqual(sheet['C5'].font.name,'Calibri')
        self.assertEqual(sheet['C5'].font.sz,10)
        self.assertEqual(sheet['B5'].value,datetime(2026,11,10))
        self.assertEqual(sheet['B5'].number_format,'dd-mm-yyyy')
        self.assertEqual(sheet.row_dimensions[4].height,54)
        book.close()

    def test_status_rules_extend_to_new_orders_without_changing_rules_or_other_sheets(self):
        from openpyxl.formatting.rule import FormulaRule,Rule
        from openpyxl.styles import PatternFill
        from production_export import append_rows
        from io import BytesIO
        path=self.files['co'];book=load_workbook(path);sheet=book.active
        statuses=[('Completed and Delivered','FFFF99'),('Cancelled','FF0000'),('Awaiting for Clarification','A66BD3')]
        for name,color in statuses:
            sheet.conditional_formatting.add('A2:M2',FormulaRule(formula=[f'$H2="{name}"'],fill=PatternFill('solid',fgColor=color)))
        sheet.conditional_formatting.add('C1:C1048576',Rule(type='duplicateValues'))
        sheet.conditional_formatting.add('K2:K2',FormulaRule(formula=['K2>0'],fill=PatternFill('solid',fgColor='00FF00')))
        book['Escalations'].conditional_formatting.add('A1:A3',Rule(type='duplicateValues'))
        book.save(path);book.close()
        data=append_rows(path,[google_row({'Order Number':'new-rule','Status':'Search In Progress','Product':'Update'})])
        book=load_workbook(BytesIO(data));sheet=book.active
        by_range={str(region.sqref):sheet.conditional_formatting[region] for region in sheet.conditional_formatting}
        self.assertEqual([rule.formula for rule in by_range['A2:M3']],[[f'$H2="{name}"'] for name,_ in statuses])
        self.assertEqual([rule.dxf.fill.fgColor.rgb for rule in by_range['A2:M3']],['00'+color for _,color in statuses])
        self.assertIn('C1:C1048576',by_range)
        self.assertIn('K2',by_range)
        self.assertEqual(str(next(iter(book['Escalations'].conditional_formatting)).sqref),'A1:A3')
        # Saving a later status edit retains the native rule and the new row's coverage.
        sheet['H3']='Completed and Delivered';stream=BytesIO();book.save(stream);book.close()
        reopened=load_workbook(stream);self.assertEqual(reopened.active['H3'].value,'Completed and Delivered')
        self.assertIn('A2:M3',[str(region.sqref) for region in reopened.active.conditional_formatting]);reopened.close()

    def test_external_change_prevents_writes(self):
        info,_=plan(self.root,self.report)
        original=self.files['full'].read_bytes()
        with self.files['co'].open('ab') as file:file.write(b'changed')
        with self.assertRaisesRegex(ValueError,'changed'):proceed(info,self.root/'exports'/'two')
        self.assertEqual(self.files['full'].read_bytes(),original)

    def test_second_replace_failure_restores_first(self):
        info,_=plan(self.root,self.report)
        original={k:p.read_bytes() for k,p in self.files.items()}
        import os
        real=os.replace
        calls=[]
        def fail_second(source,target):
            calls.append(target)
            if len(calls)==2:raise PermissionError('locked')
            return real(source,target)
        with patch('production_export.os.replace',side_effect=fail_second):
            with self.assertRaises(PermissionError):proceed(info,self.root/'exports'/'three')
        for kind,p in self.files.items():self.assertEqual(p.read_bytes(),original[kind])

    def test_a_folder_with_one_workbook_does_not_require_a_split_pair(self):
        self.files['full'].unlink()
        workbook = self.files['co'].with_name('December production.xlsx')
        self.files['co'].rename(workbook)
        (self.root / '~$December production.xlsx').touch()
        self.assertEqual(discover(self.root), {'report': workbook})
        workbook.unlink()
        with self.assertRaisesRegex(ValueError,'No Excel report'):discover(self.root)

    def test_google_column_mapping(self):
        row=google_row({'Order Number':'ONE','Task Status':'SearchFix','St':'IL','Last User':'Person','Comment':'Note'})
        self.assertEqual((row['Status'],row['State'],row['Assignee'],row['Comments']),('SearchFix','IL','Person',''))

    def test_search_in_progress_comments_override_for_plan_and_export(self):
        from production_export import cell_value
        for status in ('Search in Progress','Search In Progress',' search IN progress '):
            raw={'Order Number':'SEARCH','Status':status,'ETA Comments':'[Int] - TV Auto Suspend'}
            self.assertEqual(google_row(raw)['Comments'],'New Order')
            for column in ('Comments', 'Comment', 'ETA Comments'):
                self.assertEqual(cell_value(column,{'Status':status,'Comments':'Old note'}),'New Order')
                self.assertEqual(cell_value(column,{'Status':'Home Builders','Comments':'Old note'}),'')
        self.assertEqual(google_row({'Status':'SearchFix','Comments':'Keep note'})['Comments'],'')
        info, result = plan(self.root, self.report, status_overrides={
            'new-full':'Home Builders', 'new-co':'Search In Progress'})
        for rows in (result['rows'], [r for item in info.values() for r in item['additions']]):
            comments = {r['Order Number']:r['Comments'] for r in rows}
            self.assertEqual(comments['new-full'], '')
            self.assertEqual(comments['new-co'], 'New Order')

    def test_api_requires_checked_plan_and_downloads_both_workbooks(self):
        from flask import Flask
        from types import SimpleNamespace
        from production_export import register_production_export
        settings={}
        store=SimpleNamespace(root=self.root/'previews',list=lambda:[{'id':1,'name':'preview1'}])
        workspace=SimpleNamespace(store=store,read=lambda:settings,save=lambda **values:settings.update(values))
        app=Flask(__name__)
        register_production_export(app,workspace,lambda preview_id:self.report)
        client=app.test_client()
        originals={kind:path.read_bytes() for kind,path in self.files.items()}
        body={'folder':str(self.root),'preview_id':1}
        self.assertEqual(client.post('/api/production-report/proceed',json=body).status_code,409)
        check=client.post('/api/production-report/check',json=body)
        self.assertEqual(check.status_code,200)
        body['fingerprint']=check.json['fingerprint']
        result=client.post('/api/production-report/proceed',json=body)
        self.assertEqual(result.status_code,200)
        self.assertTrue(result.json['completed'])
        for file in result.json['downloads']:
            response=client.get(file['url'])
            self.assertEqual(response.status_code,200)
            self.assertIn(file['name'],response.headers['Content-Disposition'])
            response.close()
        again=client.post('/api/production-report/proceed',json=body)
        self.assertEqual(again.status_code,409)
        restore=result.json['revert']
        self.assertTrue(restore['token'])
        # The checkpoint is discovered from durable backups after a fresh config read.
        self.assertEqual(client.get('/api/production-report').json['revert']['token'],restore['token'])
        reverted=client.post('/api/production-report/revert',json={'folder':str(self.root),'token':restore['token']})
        self.assertEqual(reverted.status_code,200,reverted.json)
        for kind,path in self.files.items():self.assertEqual(path.read_bytes(),originals[kind])
        self.assertIsNone(client.get('/api/production-report').json['revert'])
        self.assertEqual(client.post('/api/production-report/revert',json={'folder':str(self.root),'token':restore['token']}).status_code,409)

    def test_api_completion_only_preserves_order_rows_and_statuses_in_files_and_downloads(self):
        from flask import Flask
        from preview_store import PreviewStore
        from report_workspace import ReportWorkspace, register_report_routes
        from threading import Lock
        for kind,path in self.files.items():
            book=load_workbook(path);book.active.cell(1,14,'Out Time')
            if kind=='co':book.active.cell(2,8,'Assign to ABS')
            book.save(path);book.close()
        self.report['rows'].append({'Order Number':'co-old','Product':'Update','Status':'SearchFix'})
        self.report['summary']=[{'Status':'Assign to ABS'},{'Status':'SearchFix'},{'Status':'Search In Progress'}]
        workspace=ReportWorkspace(PreviewStore(self.root/'previews'))
        workspace.save(sla_comparison_report={'rows':[{'order_number':'co-old','status':'Assign to ABS','product':'Update'}]})
        app=Flask(__name__)
        register_report_routes(app,workspace,Lock(),None,None,lambda:None)
        for name,value in [('preview_snapshot',{'uses_queue_status':False}),('build_sla_status',self.report)]:
            mock=patch(f'sla_status.{name}',return_value=value)
            mock.start()
            self.addCleanup(mock.stop)
        client=app.test_client()
        imported=client.post('/api/report-import',data={'files':[
            (BytesIO(path.read_bytes()),path.name) for path in self.files.values()]})
        self.assertEqual(imported.status_code,201,imported.json)
        before=client.get('/api/capacity-report/details?month=2026-11&aggregate=true').json
        self.assertEqual(before['counts']['Completed'],0)
        completion=Workbook();completion.active.append(['Order Number','Completed Time (hours)'])
        completion.active.append(['full-old','11/11/2026 6:19:29 PM'])
        stream=BytesIO();completion.save(stream);completion.close();stream.seek(0)
        upload=client.post('/api/production-report/completion-upload',data={'file':(stream,'ExcelReport.xlsx')})
        self.assertEqual(upload.status_code,200,upload.json)
        body={'folder':str(self.root),'preview_id':1,'completion_token':upload.json['token']}
        initial=client.post('/api/production-report/check',json=body).json
        body['export_options']={'new_orders':False,'status_changes':False,'completion_times':True}
        # A checked all-categories plan cannot be used with changed switches.
        body['fingerprint']=initial['fingerprint']
        self.assertEqual(client.post('/api/production-report/proceed',json=body).status_code,409)
        checked=client.post('/api/production-report/check',json=body).json
        self.assertEqual(initial['candidate_fingerprint'],checked['candidate_fingerprint'])
        self.assertEqual(checked['export_options'],dict(body['export_options'],completed_tv=False))
        self.assertEqual(sum(r['missing'] for r in checked['candidate_reports']),2)
        body['fingerprint']=checked['fingerprint']
        result=client.post('/api/production-report/proceed',json=body)
        self.assertEqual(result.status_code,200,result.json)
        self.assertEqual(sum(r['missing'] for r in result.json['reports']),0)
        self.assertEqual(sum(r['status_changed'] for r in result.json['reports']),0)
        self.assertEqual(sum(r['completion_count'] for r in result.json['reports']),1)
        self.assertEqual(result.json['refreshed_imports'],[self.files['full'].name,self.files['co'].name])
        after=client.get('/api/capacity-report/details?date=2026-11-11').json
        self.assertEqual(after['counts']['Completed'],1)
        for file in result.json['downloads']:
            response=client.get(file['url']);book=load_workbook(BytesIO(response.data))
            sheet=book.active
            self.assertEqual(sheet.max_row,2)
            if 'Full Search' in file['name']:
                self.assertEqual(sheet.cell(2,8).value,'Completed and delivered')
                self.assertEqual(sheet.cell(2,14).value,datetime(2026,11,11,18,19,29))
            else:self.assertEqual(sheet.cell(2,8).value,'Assign to ABS')
            book.close();response.close()
        for kind,path in self.files.items():
            book=load_workbook(path)
            self.assertEqual(book.active.max_row,2)
            self.assertEqual(book.active.cell(2,8).value,'Assign to ABS' if kind=='co' else 'Completed and delivered')
            book.close()
        reverted=client.post('/api/production-report/revert',json={'folder':str(self.root),'token':result.json['revert']['token']})
        self.assertEqual(reverted.status_code,200,reverted.json)
        restored=client.get('/api/capacity-report/details?month=2026-11&aggregate=true').json
        self.assertEqual(restored['counts']['Completed'],0)

    def test_proceed_writes_exact_uploaded_and_resolved_out_times_in_both_workbooks(self):
        from flask import Flask
        from types import SimpleNamespace
        from production_export import register_production_export

        full_number = 'TPS-AD-P1556706'
        co_number = '101-10964075'
        new_number = 'TDS-AD-P1558116'
        self.report['rows'][0]['Order Number'] = full_number
        self.report['rows'][1]['Order Number'] = new_number
        for kind, path in self.files.items():
            book = load_workbook(path)
            sheet = book.active
            sheet.cell(1, 14, 'Out Time')
            sheet.cell(2, 14, datetime(2026, 11, 5)).number_format = 'mm/dd/yyyy'
            sheet.cell(2, 3, full_number if kind == 'full' else co_number)
            if kind == 'co':
                sheet.cell(2, 8, 'Assign to ABS')
            book.save(path)
            book.close()

        settings = {}
        store = SimpleNamespace(root=self.root/'previews', list=lambda: [{'id': 1}])
        workspace = SimpleNamespace(store=store, read=lambda: settings, save=lambda **values: settings.update(values))
        app = Flask(__name__)
        register_production_export(app, workspace, lambda _: self.report)
        client = app.test_client()

        expected = {
            full_number: datetime(2026, 11, 7, 2),
            co_number: datetime(2026, 11, 8, 9, 46, 9, 351000),
            new_number: datetime(2026, 11, 8, 0, 36, 15),
            'new-co': datetime(2026, 11, 8, 8, 58, 53),
        }
        report = Workbook()
        report.active.append(['Order Number', 'Completed Time (hours)'])
        report.active.append([full_number, '11/7/2026 02:00:00'])
        report.active.append(['P1556706', '11/7/2026 03:00:00'])
        report.active.append(['new-co', '11/8/2026 8:58:53 AM'])
        completed = report.create_sheet('Completed orders')
        completed.append(['Order number', 'Product', 'Completed Time (hours)'])
        completed.append(['TDS-AD-101-10964075', 'Update', expected[co_number]])
        completed.append(['P1558116', 'Full Search', '2026-11-08T00:36:15Z'])
        stream = BytesIO()
        report.save(stream)
        report.close()
        stream.seek(0)
        upload = client.post('/api/production-report/completion-upload', data={'file': (stream, 'ExcelReport.xlsx')})
        self.assertEqual(upload.json['conflicts'], 1)
        self.assertEqual(
            {row['Order Number']:row['Out Time'] for row in upload.json['completion_rows']},
            {'TDS-AD-101-10964075': expected[co_number].isoformat(sep=' '),
             'P1558116': expected[new_number].isoformat(sep=' '),
             'new-co': expected['new-co'].isoformat(sep=' ')},
        )
        candidate = upload.json['conflict_rows'][0]['candidates'][0]
        self.assertEqual(candidate['time_ist'], expected[full_number].isoformat(sep=' '))
        serials = client.post('/api/production-report/completion-serials', json={
            'token': upload.json['token'], 'folder': str(self.root),
        })
        self.assertEqual(serials.json['serials'], {full_number.casefold(): '1', 'tds-ad-101-10964075': '1'})

        moved = client.post('/api/production-report/resolve-conflicts-version', json={
            'token': upload.json['token'],
            'resolutions': [{'order_number': full_number, 'time_ist': candidate['time_ist']}],
        })
        self.assertEqual(moved.status_code, 200, moved.json)
        request = {
            'folder': str(self.root), 'preview_id': 1, 'completion_token': moved.json['token'],
            'export_options': dict(new_orders=True, status_changes=True, completion_times=True, completed_tv=True),
        }
        checked = client.post('/api/production-report/check', json=request)
        self.assertEqual(checked.status_code, 200, checked.json)
        result = client.post('/api/production-report/proceed', json=dict(request, fingerprint=checked.json['fingerprint']))
        self.assertEqual(result.status_code, 200, result.json)

        for path in self.files.values():
            with self.subTest(path=path.name):
                book = load_workbook(path)
                for row in book.active.iter_rows(min_row=2):
                    order = row[2].value
                    if order in expected:
                        self.assertEqual(row[13].value, expected.pop(order))
                        self.assertEqual(row[13].number_format, 'yyyy-mm-dd hh:mm:ss.000')
                book.close()
        self.assertEqual(expected, {})
        rechecked = client.post('/api/production-report/check', json=request)
        self.assertEqual(sum(report['completion_count'] for report in rechecked.json['reports']), 0)

    def checkpoint(self):
        from production_export import revert_checkpoint
        import json
        info,_=plan(self.root,self.report)
        output=self.root/'exports'/('a'*32)
        proceed(info,output)
        (output/'files.json').write_text(json.dumps({kind:path.name for kind,path in self.files.items()}))
        return revert_checkpoint(self.root,self.root/'exports')

    def test_revert_blocks_later_manual_edits(self):
        from production_export import revert_excel
        checkpoint=self.checkpoint()
        original=self.files['full'].read_bytes()
        with self.files['co'].open('ab') as file:file.write(b'manual edit')
        changed=self.files['co'].read_bytes()
        with self.assertRaisesRegex(ValueError,'changed after Proceed'):revert_excel(checkpoint)
        self.assertEqual(self.files['full'].read_bytes(),original)
        self.assertEqual(self.files['co'].read_bytes(),changed)

    def test_failed_revert_restores_both_updated_files(self):
        from production_export import revert_excel
        import os
        checkpoint=self.checkpoint()
        updated={kind:path.read_bytes() for kind,path in self.files.items()}
        real=os.replace
        calls=[]
        def fail_second(source,target):
            calls.append(target)
            if len(calls)==2:raise PermissionError('locked')
            return real(source,target)
        with patch('production_export.os.replace',side_effect=fail_second):
            with self.assertRaises(PermissionError):revert_excel(checkpoint)
        for kind,path in self.files.items():self.assertEqual(path.read_bytes(),updated[kind])

    def test_revert_restores_status_changes_and_removes_added_orders(self):
        from production_export import revert_excel
        import json
        book=load_workbook(self.files['full']);book.active.cell(2,8).value='Assign to ABS';book.save(self.files['full']);book.close()
        originals={kind:path.read_bytes() for kind,path in self.files.items()}
        info,_=plan(self.root,self.report,comparison_rows=[{'order_number':'full-old','status':'Assign to ABS','product':'Full Title'}])
        output=self.root/'exports'/('b'*32)
        proceed(info,output)
        (output/'files.json').write_text(json.dumps({kind:path.name for kind,path in self.files.items()}))
        from production_export import revert_checkpoint
        revert_excel(revert_checkpoint(self.root,self.root/'exports'))
        for kind,path in self.files.items():self.assertEqual(path.read_bytes(),originals[kind])


if __name__=='__main__':unittest.main()
