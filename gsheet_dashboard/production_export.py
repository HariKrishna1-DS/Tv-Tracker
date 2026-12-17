"""Previewed production workbook additions, status and completion-date updates."""
from collections import Counter
from copy import copy
from datetime import date, datetime, time, timedelta
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import threading
from uuid import uuid4
from zipfile import BadZipFile

from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException
from openpyxl.formula.translate import Translator
from openpyxl.utils import get_column_letter
from openpyxl.styles.numbers import is_date_format
from openpyxl.formatting.formatting import ConditionalFormattingList
from openpyxl.worksheet.cell_range import CellRange, MultiCellRange
from new_order_report import new_order_comment
from product_names import full_product
from portal_time import capture_time

LOCK = threading.Lock()
COMMENT_HEADERS = {'comments', 'comment', 'etacomments'}
EXACT_OUT_TIME_FORMAT = 'yyyy-mm-dd hh:mm:ss.000'
EXACT_OUT_TIME_FORMATS = {EXACT_OUT_TIME_FORMAT, 'yyyy-mm-dd hh:mm:ss'}
SERIAL_NUMBER_HEADERS = {'no', 'sno', 'serialno', 'serialnumber'}
GOOGLE_COLUMNS = ['No', 'Date', 'Order Number', 'TraceQ Id', 'State', 'County', 'Client',
    'Online/Ground', 'Product', 'Status', 'ETA', 'Comments', 'Assignee', 'Searcher',
    'Clarification Requested', 'Shift', 'Process date', 'Review/QC', 'Expense',
    'In-Time', 'Out Time', 'SLA Expiration', 'Free Site', 'review']


def norm(value):
    return re.sub(r'[^a-z0-9]', '', str(value or '').casefold())


# User-assigned C-O/Update products, including labels truncated by the queue UI.
def default_product_destination(product):
    value = norm(product)
    if value in {'bulktwoowner', 'clientreview', 'newowner', 'reofulltitle'}:
        return 'co'
    if value.startswith(('attorneyappro', 'homebuilderl', 'homebuilderu', 'qualitycontro', 'updatelegal')):
        return 'co'
    return None


def number(value):
    # Preserve punctuation: hyphens and slashes can distinguish real orders.
    return str(value or '').strip().casefold()


def completion_order_number(value):
    """Compare the entire order number after removing an optional AD prefix."""
    return re.sub(r'^(?:tps|tds)-ad-', '', number(value), count=1)


def completion_order_index(values):
    """Allow uploads saved before prefix matching and skip their ambiguous aliases."""
    matches, conflicts = {}, set()
    for order, value in (values or {}).items():
        key = completion_order_number(order)
        if key in matches and matches[key] != value:
            conflicts.add(key)
        matches[key] = value
    return {key:value for key, value in matches.items() if key and key not in conflicts}


def completed_status(value):
    return norm(str(value or '').replace('&','and')) in ('completed','completedanddelivered')


def friday_completion(value):
    """Keep wall-clock time; move weekend completion dates to the prior Friday."""
    from monthly_production import local_datetime
    parsed = local_datetime(value)
    if parsed and parsed.weekday() >= 5:
        parsed -= timedelta(days=parsed.weekday()-4)
    return parsed


def out_time_text(value):
    return value.isoformat() if isinstance(value, datetime) else str(value or '')


def protected_status(value):
    return completed_status(value) or norm(value).startswith('needtoassign')


def get(row, *keys):
    for key in keys:
        if row.get(key) not in (None, ''):
            return row[key]
    return ''


def google_row(row):
    received = get(row, 'Arrival Time', 'In-Time', 'RequestArrivalTime', 'In Time')
    status = get(row, 'Status', 'Task Status')
    result = dict(zip(GOOGLE_COLUMNS, ['', get(row, 'Arrival Date', 'Date', 'Received Date') or received, row.get('Order Number', ''),
        get(row, 'TraceQ Id', 'TraceQ ID'), get(row, 'State', 'St'), row.get('County', ''), row.get('Client', ''),
        get(row, 'Online/Ground', 'Online/ Ground', 'Online/Gorund'), full_product(row.get('Product', '')),
        status, get(row, 'ETA'), new_order_comment(status),
        get(row, 'Assignee', 'Last User'), row.get('Searcher', ''), row.get('Clarification Requested', ''),
        row.get('Shift', ''), get(row, 'Process date', 'Completed Time'), row.get('Review/QC', ''),
        row.get('Expense', ''), received, row.get('Out Time', ''),
        get(row, 'SLA Expiration', 'SLA Status Expiration', 'SLA Expiration*'), row.get('Free Site', ''), row.get('review', '')]))
    return result


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def discover(folder, *, single_report=False):
    path = Path(str(folder).strip().strip('"')).expanduser()
    if not path.is_absolute():
        raise ValueError('Enter an existing folder or Excel file path that Tv Tracker can access.')

    def is_workbook(file):
        return (file.suffix.lower() in ('.xlsx', '.xlsm')
                and not file.name.startswith(('~$', '.tv-tracker-')) and file.is_file())

    if path.suffix.lower() in ('.xlsx', '.xlsm') and not path.is_dir():
        if is_workbook(path):
            return {'report': path}
        raise ValueError(f'Cannot open the Excel report "{path.name}". Check the file name and access to its folder or network share.')
    if not path.is_dir():
        raise ValueError('Enter an existing folder or Excel file path that Tv Tracker can access.')

    workbooks = [file for file in path.iterdir() if is_workbook(file)]
    if len(workbooks) == 1:
        return {'report': workbooks[0]}
    reports = [file for file in workbooks if norm(file.stem).startswith('tvsearchproductionreport')]
    split_prefixes = {'full': 'tvsearchproductionreportfullsearch', 'co': 'tvsearchproductionreportcoandupdate'}
    consolidated = [file for file in reports if not norm(file.stem).startswith(tuple(split_prefixes.values()))]
    if not single_report and not consolidated and len(reports) == 2:
        legacy = {kind: file for kind, prefix in split_prefixes.items()
                  for file in reports if norm(file.stem).startswith(prefix)}
        if len(legacy) == 2:
            return legacy
    if reports:
        candidates = reports if single_report else consolidated or reports
        selected = max(candidates, key=lambda file: (file.stat().st_mtime_ns, file.name))
        return {'report': selected}
    if workbooks:
        raise ValueError('Multiple Excel workbooks found. Enter the full path to the production report.')
    raise ValueError('No Excel report (.xlsx or .xlsm) found in this folder.')


def template(path, *, data_only=False):
    book = load_workbook(path, data_only=data_only, keep_vba=not data_only and path.suffix.lower() == '.xlsm')
    matches = []
    for sheet in book:
        for r in range(1, min(sheet.max_row, 15) + 1):
            headers = [str(c.value or '').strip() for c in sheet[r]]
            if {'ordernumber', 'product', 'status'}.issubset({norm(h) for h in headers}):
                matches.append((sheet, r, headers))
                break
    if len(matches) != 1:
        book.close()
        raise ValueError(f'{path.name}: expected one order worksheet with Order Number, Product and Status headers.')
    sheet, header_row, headers = matches[0]
    oi, pi = next(i for i,h in enumerate(headers) if norm(h)=='ordernumber'), next(i for i,h in enumerate(headers) if norm(h)=='product')
    existing, products = set(), set()
    for row in sheet.iter_rows(min_row=header_row+1, values_only=True):
        if row[oi]:
            existing.add(number(row[oi]))
            if row[pi]: products.add(str(row[pi]).strip())
    return book, sheet, header_row, headers, existing, products


def workbook_orders(rows, headers, order_index, status_index, queue):
    """Show the worksheet's orders and values with SLA Status alongside them."""
    columns = ['Order Number', 'Status', 'SLA Category', 'Workbook Status']
    headings = {}
    for index, header in enumerate(headers):
        if not header or index in (order_index, status_index):
            continue
        name = header
        suffix = 2
        while name in columns:
            name = f'{header} ({suffix})'
            suffix += 1
        headings[index] = name
        columns.append(name)

    orders = []
    for cells in rows:
        identity = cells[order_index]
        if not number(identity):
            continue
        sla = queue.get(number(identity), {})
        order = {'Order Number': str(identity), 'Status': sla.get('Status', ''),
                 'SLA Category': sla.get('SLA Category', ''), 'Workbook Status': out_time_text(cells[status_index])}
        for index, heading in headings.items():
            value = cells[index]
            if isinstance(value, (date, time)):
                value = value.isoformat()
            elif isinstance(value, timedelta):
                value = str(value)
            order[heading] = full_product(value) if norm(heading) == 'product' else value
        orders.append(order)
    return columns, orders


def production_serial_numbers(folder, order_numbers, *, single_report=False):
    order_keys = {completion_order_number(order) for order in order_numbers}
    serials = {}
    for path in discover(folder, single_report=single_report).values():
        book, sheet, header_row, headers, _, _ = template(path, data_only=True)
        try:
            order_column = next(i for i, header in enumerate(headers) if norm(header) == 'ordernumber')
            serial_column = next((i for i, header in enumerate(headers)
                                  if norm(header) in SERIAL_NUMBER_HEADERS), None)
            for row in sheet.iter_rows(min_row=header_row + 1, values_only=True):
                key = completion_order_number(row[order_column])
                if key not in order_keys:
                    continue
                matches = serials.setdefault(key, {})
                serial = row[serial_column] if serial_column is not None else None
                if serial is not None and str(serial).strip():
                    matches[str(serial).strip()] = None
        finally:
            book.close()
    return {number(order): ', '.join(serials[key]) for order in order_numbers.values()
            if (key := completion_order_number(order)) in serials}


def read_completion_report(data, excluded_orders=None, record_timestamp=None):
    """Read absolute completion timestamps; conflicting duplicates are excluded."""
    from monthly_production import local_datetime
    book = load_workbook(BytesIO(data), read_only=True, data_only=True)
    values, conflicts, found = {}, set(), False
    try:
        for sheet in book:
            rows = sheet.iter_rows(values_only=True)
            for index, row in enumerate(rows):
                headers = [norm(value) for value in row]
                if 'ordernumber' in headers and 'completedtimehours' in headers:
                    oi, ti = headers.index('ordernumber'), headers.index('completedtimehours')
                    pi = next((headers.index(key) for key in ('product', 'producttype') if key in headers), None)
                    found = True
                    break
                if index >= 14: break
            else: continue
            if 'ordernumber' not in headers or 'completedtimehours' not in headers: continue
            for row in rows:
                key = completion_order_number(row[oi])
                raw = row[ti]
                # Numeric hours are durations, not an absolute Out Time.
                value = local_datetime(raw) if isinstance(raw, (str, datetime)) else None
                if not key or value is None: continue
                value = value.isoformat()
                prod = full_product(str(row[pi])) if (pi is not None and pi < len(row) and row[pi] is not None) else ''
                if record_timestamp is not None:
                    try:
                        record_timestamp(key, str(row[oi]).strip(), value, prod)
                    except TypeError:
                        record_timestamp(key, str(row[oi]).strip(), value)
                if key in values and values[key] != value: conflicts.add(key)
                values[key] = value
        if not found: raise ValueError('Use an ExcelReport with Order Number and Completed Time (hours).')
        if excluded_orders is not None:
            excluded_orders.update(conflicts)
        return {key:value for key,value in values.items() if key not in conflicts}, len(conflicts)
    finally:
        book.close()


def plan(folder, report, routes=None, comparison_rows=None, status_overrides=None, completion_times=None,
         export_options=None, *, product_completion_times=None, shared_report_path=False, selected_new_orders=None):
    from monthly_production import local_datetime
    exact_times = {key: local_datetime(value) for key, value in completion_order_index(completion_times).items()}
    product_times_by_order = completion_order_index(product_completion_times)
    options = dict(new_orders=True, status_changes=True, completion_times=True, completed_tv=False)
    if export_options is not None:
        if not isinstance(export_options, dict) or any(key not in options or type(value) is not bool for key, value in export_options.items()):
            raise ValueError('Invalid export options. Choose On or Off for each update type.')
        options.update(export_options)
    if not any(options.values()):
        raise ValueError('Turn on at least one export option.')
    files = discover(folder, single_report=shared_report_path)
    queue = {}
    for row in report.get('rows', []) + report.get('excluded_rows', []):
        key = number(row.get('Order Number'))
        if key:
            queue.setdefault(key, row)
    workbook_columns = workbook_rows = None
    info, known = {}, {}
    for kind, path in files.items():
        book, sheet, hr, headers, existing, products = template(path, data_only=kind == 'report')
        order_index=next(i for i,h in enumerate(headers) if norm(h)=='ordernumber')
        product_index=next(i for i,h in enumerate(headers) if norm(h)=='product')
        status_index=next(i for i,h in enumerate(headers) if norm(h)=='status')
        cells = list(sheet.iter_rows(min_row=hr+1, values_only=True))
        statuses = {number(row[order_index]): out_time_text(row[status_index]) for row in cells if row[order_index]}
        protected = {number(row[order_index]) for row in cells if row[order_index] and protected_status(row[status_index])}
        if kind == 'report':
            workbook_columns, workbook_rows = workbook_orders(cells, headers, order_index, status_index, queue)
        info[kind] = dict(path=path, sheet=sheet.title, headers=headers, existing=existing,
                          sha256=digest(path), additions=[], changes=[], skipped=0, statuses=statuses)
        info[kind]['protected']=protected
        times, tv_updates, kept, unmatched = [], [], 0, 0
        out_index = next((i for i,h in enumerate(headers) if norm(h)=='outtime'), None)
        if completion_times is not None and out_index is None and options['completion_times']:
            raise ValueError(f'{path.name}: Out Time column is required for completion updates.')
        if out_index is not None:
            info[kind]['exact_times'] = {}
            for r in range(hr+1, sheet.max_row+1):
                identity = sheet.cell(r,order_index+1).value
                previous_status = sheet.cell(r,status_index+1).value
                if not identity: continue
                cell = sheet.cell(r,out_index+1)
                current = cell.value
                key = completion_order_number(identity)
                product_times = product_times_by_order.get(key, {})
                product_time = product_times.get(norm(full_product(sheet.cell(r, product_index+1).value)))
                exact = local_datetime(product_time) if product_time else exact_times.get(key)
                if not completed_status(previous_status):
                    if exact:
                        tv_updates.append({'row':r,'Order Number':str(identity),
                            'PreviousStatus':str(previous_status or ''), 'Status':'Completed and Delivered',
                            'Previous Out Time':out_time_text(current), 'Out Time':exact.isoformat()})
                    continue
                if exact:
                    if current != exact or cell.number_format not in EXACT_OUT_TIME_FORMATS:
                        times.append({'row':r,'Order Number':str(identity), 'exact_out_time':True,
                                      'Previous Out Time':out_time_text(current), 'Out Time':exact.isoformat()})
                    else:
                        kept += 1
                elif current is not None and str(current).strip():
                    # Keep exact timestamps written by a previous completion upload.
                    adjusted = None if cell.number_format in EXACT_OUT_TIME_FORMATS else friday_completion(current)
                    if adjusted and adjusted != local_datetime(current):
                        times.append({'row':r,'Order Number':str(identity),
                                      'Previous Out Time':out_time_text(current), 'Out Time':adjusted.isoformat()})
                    else:
                        kept += 1
                else: unmatched += 1
        if out_index is None and options['completed_tv'] and completion_times:
            raise ValueError(f'{path.name}: Out Time column is required for Completed in TV updates.')
        info[kind].update(completion_updates=times, completed_tv_updates=tv_updates, completion_kept=kept, completion_unmatched=unmatched)
        for product in products:
            known.setdefault(norm(full_product(product)), set()).add(kind)
        book.close()
    from sla_compare import assignment_pending, compare_sla_with_production, normalize_status, read_production_file
    moved = {}
    if 'report' not in files:
        # Preserve the saved comparison and status eligibility rules for split reports.
        if comparison_rows is None:
            comparison_rows = [row for path in files.values() for row in read_production_file(path)]
        comparison = compare_sla_with_production(report, comparison_rows, report.get('preview_name', ''))
        status_rows = report.get('summary') if 'summary' in report else report.get('rows', [])
        allowed_statuses = {norm(normalize_status(row.get('Status', ''))) for row in (status_rows or [])
                            if row.get('Status') and norm(row['Status']) != 'grandtotal'}
        moved = {number(row['order_number']): row for row in comparison['orders']
                 if row['match_type'] == 'status_moved'
                 and norm(normalize_status(row.get('sla_status'))) in allowed_statuses
                 and norm(normalize_status(row.get('prod_status'))) in allowed_statuses}
    unresolved, counts = set(), Counter()
    preview = []
    for key, raw in queue.items():
        present = next((kind for kind,item in info.items() if key in item['existing']), None)
        row = google_row(raw)
        product = str(row['Product']).strip()
        counts[product] += 1
        explicit = (routes or {}).get(product)
        choices = known.get(norm(product), set())
        # Queue captures can contain visibly truncated product labels.
        if not choices and product.endswith(('..', '…')):
            prefix=norm(product.rstrip('.…'))
            choices=set().union(*(kinds for name,kinds in known.items() if prefix and name.startswith(prefix)))
        if present:
            info[present]['skipped'] += 1
            old = info[present]['statuses'].get(key, '')
            protected = any(key in item['protected'] for item in info.values())
            if present == 'report':
                target = row['Status']
                if (not protected and not assignment_pending(old) and target not in ('', '(Blank)')
                        and normalize_status(old).casefold() != normalize_status(target).casefold()):
                    info[present]['changes'].append(dict(row, PreviousStatus=old))
            elif key in moved and not protected:
                change = moved[key]
                info[present]['changes'].append(dict(row, PreviousStatus=change['imported_prod_status'], Status=change['sla_status']))
            preview.append(dict(row,Destination=files[present].name))
            continue
        if 'report' in files:
            kind = 'report'
        else:
            kind = explicit if explicit in files else default_product_destination(product)
        if kind is None:
            kind = next(iter(choices)) if len(choices)==1 else None
        if kind is None:
            unresolved.add(product or '(Blank)')
            continue
        # An existing order in either report is retained and never duplicated.
        if capture_time(row['SLA Expiration']) is not None:
            row['ETA'] = row['SLA Expiration']
        info[kind]['additions'].append(row)
        exact = exact_times.get(completion_order_number(key))
        if exact and 'exact_times' in info[kind]:
            info[kind]['exact_times'][key] = exact.isoformat()
        preview.append(dict(row, Destination=files[kind].name))
    if status_overrides is not None and not isinstance(status_overrides,dict):
        raise ValueError('Invalid planned status selections.')
    eligible={number(row['Order Number']):row for item in info.values() for row in item['additions']+item['changes']}
    for identity,status in (status_overrides or {}).items():
        if not isinstance(status,str) or not status.strip() or len(status)>256:
            raise ValueError('Choose a nonblank status of at most 256 characters.')
        target=eligible.get(number(identity))
        if target is None:
            raise ValueError('This order is no longer eligible for an update. Check the folder again.')
        target.update(Status=status.strip(), Comments=new_order_comment(status))
        for row in preview:
            if number(row['Order Number'])==number(identity):
                row.update(Status=target['Status'], Comments=target['Comments'])
    candidate_reports = [{'kind':k, 'name':v['path'].name, 'sheet':v['sheet'],
        'existing':len(v['existing']), 'missing':len(v['additions']), 'skipped':v['skipped'],
        'orders':list(v['additions']), 'status_changed':len(v['changes']), 'changed_orders':list(v['changes']),
        'completion_count':len(v['completion_updates']), 'completion_orders':list(v['completion_updates']),
        'completed_tv_count':len(v['completed_tv_updates']), 'completed_tv_orders':list(v['completed_tv_updates']),
        'completion_kept':v['completion_kept'], 'completion_unmatched':v['completion_unmatched']} for k,v in info.items()]
    candidate_fingerprint = sha256(json.dumps({'reports':candidate_reports,'rows':preview,
        'files':{k:v['sha256'] for k,v in info.items()},'unresolved':sorted(unresolved)},sort_keys=True,default=str).encode()).hexdigest()
    # Keep the complete candidate snapshot for rechecks. Only the reviewed
    # order IDs for each filtered workbook may reach the writer, even for [].
    if selected_new_orders is not None:
        if not isinstance(selected_new_orders, dict) or set(selected_new_orders) - set(info):
            raise ValueError('Invalid selection of production reports. Check again.')
        for kind, identities in selected_new_orders.items():
            if not isinstance(identities, list) or any(not isinstance(i, str) or not number(i) for i in identities):
                raise ValueError('Invalid new order selection. Check again.')
            selected = {number(i) for i in identities}
            item = info[kind]
            item['additions'] = [row for row in item['additions'] if number(row['Order Number']) in selected]
            if len(item['additions']) != len(selected):
                raise ValueError('The selected new orders changed. Check again before proceeding.')
    # Disabled changes remain in the source and can be selected on a later check.
    for item in info.values():
        if not options['new_orders']: item['additions'] = []
        if not options['status_changes']: item['changes'] = []
        if not options['completion_times']: item['completion_updates'] = []
        if not options['completed_tv']: item['completed_tv_updates'] = []
        if not (options['new_orders'] and options['completion_times']): item.pop('exact_times', None)
    if not options['new_orders']: unresolved.clear()
    payload = {'export_options': options, 'preview_id': report.get('preview_id'), 'rows': preview,
               'files': {k: (v['path'].name, v['sha256']) for k,v in info.items()}, 'routes': routes or {},
               'changes': {k:v['changes'] for k,v in info.items()}, 'status_overrides':status_overrides or {},
               'completion_updates':{k:v['completion_updates'] for k,v in info.items()}}
    payload['selected_new_orders'] = selected_new_orders
    payload['completed_tv_updates'] = {k:v['completed_tv_updates'] for k,v in info.items()}
    payload['exact_times'] = {k:v['exact_times'] for k,v in info.items() if v.get('exact_times')}
    fingerprint = sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()
    return info, dict(fingerprint=fingerprint, preview_id=report.get('preview_id'),
        preview_name=report.get('preview_name'), columns=GOOGLE_COLUMNS,
        rows=workbook_rows if workbook_rows is not None else preview, workbook_columns=workbook_columns,
        unresolved=sorted(unresolved), products=dict(counts), export_options=options,
        export_options_version=1, candidate_reports=candidate_reports, candidate_fingerprint=candidate_fingerprint,
        reports=[{'kind':k, 'name':v['path'].name, 'sheet':v['sheet'],
            'existing':len(v['existing']), 'missing':len(v['additions']), 'skipped':v['skipped'],
            'orders':v['additions'], 'status_changed':len(v['changes']), 'changed_orders':v['changes'],
            'completion_count':len(v['completion_updates']), 'completion_orders':v['completion_updates'],
            'completed_tv_count':len(v['completed_tv_updates']), 'completed_tv_orders':v['completed_tv_updates'],
            'completion_kept':v['completion_kept'], 'completion_unmatched':v['completion_unmatched']} for k,v in info.items()])


def cell_value(header, source, occurrence=0):
    key = norm(header)
    if key in COMMENT_HEADERS:
        return new_order_comment(source.get('Status'))
    aliases = {'onlinegorund':'Online/Ground', 'processeddate':'Process date', 'processdate':'Process date',
               'freesite':'Free Site', 'intime':'In-Time', 'arrivaltime':'In-Time', 'requestarrivaltime':'In-Time',
               'arrivaldate':'Date', 'receiveddate':'Date', 'slaexpiration':'SLA Expiration'}
    if key == 'sla':
        # The second SLA column in Full Search is the completion classification.
        return source.get('Free Site', '') if occurrence else source.get('SLA Expiration', '')
    canonical = aliases.get(key) or next((c for c in GOOGLE_COLUMNS if norm(c)==key), None)
    return source.get(canonical, '') if canonical else ''


def extend_status_formatting(sheet, header_row, headers, end_row):
    """Extend the original status rules, retaining their formulas and differential styles."""
    status_col=next((i+1 for i,h in enumerate(headers) if norm(h) in ('status','taskstatus')),None)
    if status_col is None: return
    reference=re.compile(r'(?<![A-Z0-9_])\$?'+get_column_letter(status_col)+r'\$?\d+\b',re.I)
    updated=ConditionalFormattingList()
    for region in sheet.conditional_formatting:
        for rule in sheet.conditional_formatting[region]:
            ranges=MultiCellRange(str(region.sqref))
            status_rule=rule.type=='expression' and any(reference.search(formula or '') for formula in (rule.formula or []))
            if status_rule:
                extended=[]
                for area in ranges.ranges:
                    area=CellRange(str(area))
                    if area.min_row<=header_row+1<=area.max_row and area.min_col<=status_col<=area.max_col:
                        area.max_row=max(area.max_row,end_row)
                    extended.append(str(area))
                ranges=MultiCellRange(' '.join(extended))
            new_region=copy(region)
            new_region.sqref=ranges
            updated.add(new_region,copy(rule))
    sheet.conditional_formatting=updated


def append_rows(path, rows, changes=None, completion_updates=None, completed_tv_updates=None, *, exact_times=None):
    book, sheet, hr, headers, _, _ = template(path)
    status_col = next(i+1 for i,h in enumerate(headers) if norm(h)=='status')
    updates = {number(row['Order Number']):row['Status'] for row in (changes or [])}
    order_col = next(i+1 for i,h in enumerate(headers) if norm(h)=='ordernumber')
    out_col = next((i+1 for i,h in enumerate(headers) if norm(h)=='outtime'), None)
    for update in completion_updates or []:
        r = update['row']
        cell = sheet.cell(r,out_col)
        if number(sheet.cell(r,order_col).value) != number(update['Order Number']) or not completed_status(sheet.cell(r,status_col).value):
            raise ValueError('A completed order changed. Check the folder again.')
        if out_time_text(cell.value).strip() != update.get('Previous Out Time', '').strip():
            raise ValueError('An Out Time changed since checking. Check the folder again.')
        cell.value = datetime.fromisoformat(update['Out Time'])
        if update.get('exact_out_time'): cell.number_format = EXACT_OUT_TIME_FORMAT
        elif not is_date_format(cell.number_format): cell.number_format = 'mm/dd/yyyy hh:mm:ss AM/PM'
    # Recheck the actual workbook at write time, independently of the saved comparison.
    for update in completed_tv_updates or []:
        r = update['row']
        if (number(sheet.cell(r,order_col).value) != number(update['Order Number'])
                or str(sheet.cell(r,status_col).value or '') != update['PreviousStatus']
                or out_time_text(sheet.cell(r,out_col).value) != update['Previous Out Time']):
            raise ValueError('A Completed in TV order changed. Check the folder again.')
        sheet.cell(r,status_col).value = 'Completed and Delivered'
        cell = sheet.cell(r,out_col)
        cell.value = datetime.fromisoformat(update['Out Time'])
        cell.number_format = EXACT_OUT_TIME_FORMAT
    protected={number(sheet.cell(r,order_col).value) for r in range(hr+1,sheet.max_row+1)
               if protected_status(sheet.cell(r,status_col).value)}
    for existing_row in range(hr+1, sheet.max_row+1):
        key = number(sheet.cell(existing_row,order_col).value)
        if key in updates and key not in protected:
            sheet.cell(existing_row,status_col).value = updates[key]
            sheet.cell(existing_row,status_col).data_type = 's'
    last = max([hr] + [r for r in range(hr+1,sheet.max_row+1) if sheet.cell(r,order_col).value])
    # Never overwrite preformatted totals, notes, or non-order cells beneath the data.
    start = max([last] + [r for r in range(last+1,sheet.max_row+1)
        if any(sheet.cell(r,c).value is not None for c in range(1,sheet.max_column+1))]) + 1
    # Match established body rows rather than inheriting a previously enlarged append.
    body_rows=[r for r in range(max(hr+1,last-99),last+1) if sheet.cell(r,order_col).value]
    row_height=lambda r:sheet.row_dimensions[r].height or sheet.sheet_format.defaultRowHeight or 15
    common_height=Counter(row_height(r) for r in body_rows).most_common(1)[0][0] if body_rows else 15
    style_row=next((r for r in reversed(body_rows) if row_height(r)==common_height),last)
    numbers = [sheet.cell(r,1).value for r in range(hr+1,last+1)]
    seq = max([int(v) for v in numbers if isinstance(v,(int,float))] or [0])
    if rows:
        for col, header in enumerate(headers, 1):
            if norm(header) in ('eta', 'product'):
                dimension = sheet.column_dimensions[get_column_letter(col)]
                width = 22 if norm(header) == 'eta' else min(80, max(len(str(row.get('Product', ''))) for row in rows) + 4)
                dimension.width = max(dimension.width or 0, width)
    for offset, source in enumerate(rows):
        r = start+offset
        occurrences = Counter()
        exact = (exact_times or {}).get(number(source['Order Number']))
        for col, header in enumerate(headers,1):
            cell = sheet.cell(r,col)
            previous = sheet.cell(last,col)
            if last>hr:
                cell._style = copy(sheet.cell(style_row,col)._style)
                cell.alignment = copy(sheet.cell(style_row,col).alignment)
                if not sheet.cell(style_row,col).has_style:
                    cell.font = copy(sheet.cell(style_row,order_col).font)
                    cell.alignment = copy(sheet.cell(style_row,order_col).alignment)
            value = seq+offset+1 if norm(header)=='no' else cell_value(header,source,occurrences[norm(header)])
            occurrence = occurrences[norm(header)]
            occurrences[norm(header)] += 1
            expiration_column = norm(header) in ('slaexpiration','eta') or (norm(header)=='sla' and occurrence==0)
            parsed_expiration = capture_time(value) if expiration_column and value not in (None,'') else None
            if parsed_expiration is not None:
                if norm(header)=='sla':
                    value = parsed_expiration.replace(hour=0,minute=0,second=0,microsecond=0)
                    cell.number_format = 'dd/mm/yyyy'
                elif norm(header)=='eta':
                    value = parsed_expiration
                    cell.number_format = 'dd-mm-yyyy hh:mm'
                else:
                    value = parsed_expiration
                    cell.number_format = 'mm/dd/yyyy hh:mm:ss AM/PM'
            if norm(header) in ('date','arrivaldate','receiveddate') and value not in (None,''):
                parsed_date=capture_time(value)
                if parsed_date is not None:
                    value=parsed_date
                    if not is_date_format(cell.number_format): cell.number_format='dd-mm-yyyy'
            if col == out_col and exact:
                value = datetime.fromisoformat(exact)
                cell.number_format = EXACT_OUT_TIME_FORMAT
            elif norm(header)=='outtime' and completed_status(source.get('Status')) and value not in (None,''):
                adjusted=friday_completion(value)
                if adjusted is not None:
                    value=adjusted
                    if not is_date_format(cell.number_format): cell.number_format='dd-mm-yyyy hh:mm:ss'
            if not value and previous.data_type=='f' and norm(header) not in COMMENT_HEADERS:
                value = Translator(previous.value,origin=previous.coordinate).translate_formula(cell.coordinate)
                cell.value = value
            else:
                cell.value = value
                if isinstance(value,str): cell.data_type='s'
        if last>hr: sheet.row_dimensions[r].height = row_height(style_row)
    if rows: extend_status_formatting(sheet,hr,headers,start+len(rows)-1)
    for table in sheet.tables.values():
        if rows and table.ref.split(':')[-1] == f'{get_column_letter(len(headers))}{last}':
            table.ref = f'{table.ref.split(":")[0]}:{get_column_letter(len(headers))}{start+len(rows)-1}'
    if sheet.auto_filter.ref and rows:
        sheet.auto_filter.ref = f'A{hr}:{get_column_letter(len(headers))}{start+len(rows)-1}'
    stream=BytesIO()
    book.save(stream)
    book.close()
    return stream.getvalue()


def proceed(info, output, export_options=None):
    """Stage the updates, verify no external edits, then back up and replace the workbooks."""
    output.mkdir(parents=True, exist_ok=False)
    staged, backups, replaced = {}, {}, []
    try:
        for kind,item in info.items():
            path=item['path']
            if path.with_name('~$'+path.name).exists():
                raise ValueError(f'Close {path.name} in Excel before proceeding.')
            options = export_options if export_options is not None else dict(new_orders=True,status_changes=True,completion_times=True)
            additions = item['additions'] if options.get('new_orders') is True else []
            changes = item.get('changes') if options.get('status_changes') is True else []
            completions = item.get('completion_updates') if options.get('completion_times') is True else []
            tv_updates = item.get('completed_tv_updates') if options.get('completed_tv') is True else []
            changed = additions or changes or completions or tv_updates
            exact_times = item.get('exact_times') if options.get('completion_times') is True else None
            data=append_rows(path,additions,changes,completions,tv_updates,exact_times=exact_times) if changed else path.read_bytes()
            (output/path.name).write_bytes(data)
            if changed:
                temporary=path.with_name('.tv-tracker-'+uuid4().hex+'.xlsx')
                temporary.write_bytes(data)
                staged[kind]=temporary
        for item in info.values():
            if digest(item['path'])!=item['sha256']:
                raise ValueError('A workbook changed during preparation. Check the folder again.')
        for kind in staged:
            path=info[kind]['path']
            backup=path.parent/'.tv-tracker-backups'/output.name/path.name
            backup.parent.mkdir(parents=True,exist_ok=True)
            shutil.copy2(path,backup)
            backups[kind]=backup
        for kind,temporary in staged.items():
            os.replace(temporary,info[kind]['path'])
            replaced.append(kind)
    except Exception:
        for kind in replaced:
            shutil.copy2(backups[kind],info[kind]['path'])
        raise
    finally:
        for temporary in staged.values(): temporary.unlink(missing_ok=True)
    return {k:str(p) for k,p in backups.items()}


def revert_checkpoint(folder, exports, *, single_report=False):
    """Find the latest successful Proceed, including backups from older app versions."""
    if not folder: return None
    files=discover(folder, single_report=single_report)
    backup_root=next(iter(files.values())).parent/'.tv-tracker-backups'
    if not backup_root.is_dir(): return None
    for directory in sorted(backup_root.iterdir(),key=lambda p:p.stat().st_mtime_ns,reverse=True):
        if not directory.is_dir() or not re.fullmatch('[a-f0-9]{32}',directory.name): continue
        output=exports/directory.name
        if not (output/'files.json').is_file(): continue
        names=json.loads((output/'files.json').read_text())
        if any(names.get(kind)!=path.name for kind,path in files.items()): continue
        # Never offer a second rollback into an older transaction for these files.
        if (output/'reverted.json').exists(): return None
        changed={kind:path for kind,path in files.items() if (directory/path.name).is_file()}
        if not changed: continue
        return dict(token=directory.name,files=files,changed=changed,backup=directory,output=output)
    return None


def revert_available(folder, exports, *, single_report=False):
    try: checkpoint=revert_checkpoint(folder,exports,single_report=single_report)
    except (OSError,ValueError): return None
    if not checkpoint: return None
    return {'token':checkpoint['token'],'files':[path.name for path in checkpoint['changed'].values()]}


def revert_excel(checkpoint):
    """Restore exact original bytes; roll back the restore if either replacement fails."""
    output=checkpoint['output']
    files=checkpoint['files']
    for path in files.values():
        if path.with_name('~$'+path.name).exists(): raise ValueError(f'Close {path.name} in Excel before reverting.')
        if digest(path)!=digest(output/path.name):
            raise ValueError(f'{path.name} changed after Proceed. Revert was stopped to preserve your later edits.')
    staged, current, replaced = {}, {}, []
    try:
        for kind,path in checkpoint['changed'].items():
            current[kind]=path.read_bytes()
            temp=path.with_name('.tv-tracker-revert-'+uuid4().hex+'.xlsx')
            temp.write_bytes((checkpoint['backup']/path.name).read_bytes())
            staged[kind]=temp
        # Recheck after staging, before replacing either workbook.
        if any(digest(path)!=digest(output/path.name) for path in files.values()):
            raise ValueError('A workbook changed while preparing Revert. No restore was applied.')
        for kind,temp in staged.items():
            os.replace(temp,files[kind]);replaced.append(kind)
        (output/'reverted.json').write_text(json.dumps({'reverted_at':datetime.now().isoformat()}))
    except Exception:
        for kind in replaced: files[kind].write_bytes(current[kind])
        raise
    finally:
        for temp in staged.values(): temp.unlink(missing_ok=True)


def register_production_export(app, workspace, load_report, refresh_workbooks=None, refresh_capacity=None):
    from flask import request, jsonify, send_file
    exports = workspace.store.root.parent/'production-exports'
    # Earlier upload tokens did not record which completion column each file used.
    completion_uploads = exports/'excelreport-completion-uploads'

    def refresh_imports(paths):
        if refresh_workbooks is None:
            return {}
        try:
            return {'refreshed_imports': refresh_workbooks(paths)}
        except (ValueError, OSError):
            app.logger.exception('Could not refresh imported production workbooks')
            return {'import_refresh_warning': 'Excel was saved. Re-import the production workbooks to refresh the Capacity Report.'}

    def refresh_reports(paths, shared_report_path):
        paths = tuple(paths)
        result = refresh_imports(paths)
        if shared_report_path and refresh_capacity is not None:
            result.update(refresh_capacity(paths[0]))
        return result

    @app.post('/api/production-report/completion-upload')
    def completion_upload():
        # Allow the advertised batch size without enlarging other upload routes.
        request.max_content_length = 101 * 1024 * 1024
        uploads = request.files.getlist('files') or request.files.getlist('file')
        if not 1 <= len(uploads) <= 30 or any(not upload.filename.lower().endswith('.xlsx') for upload in uploads):
            return jsonify(error='Choose between 1 and 30 ExcelReport .xlsx files.'),400
        try:
            times, excluded, names, total_bytes = {}, set(), [], 0
            candidates, order_numbers = {}, {}
            candidate_products = {}
            order_products = {}

            def record_timestamp(key, order_number, value, product=''):
                order_numbers.setdefault(key, order_number)
                candidates.setdefault(key, {}).setdefault(value, set()).add(names[-1])
                if product:
                    candidate_products.setdefault(key, {})[value] = product
                    if product not in order_products.setdefault(key, []):
                        order_products[key].append(product)

            for upload in uploads:
                data = upload.read(20*1024*1024+1)
                total_bytes += len(data)
                if len(data)>20*1024*1024 or total_bytes>100*1024*1024:
                    return jsonify(error='Each report must be at most 20 MB; the combined upload must be at most 100 MB.'),400
                names.append(Path(upload.filename).name)
                values, _ = read_completion_report(data, excluded, record_timestamp)
                for key, value in values.items():
                    if key in times and times[key] != value:
                        excluded.add(key)
                    times[key] = value
            times = {key:value for key, value in times.items() if key not in excluded}
            token = uuid4().hex
            completion_uploads.mkdir(parents=True,exist_ok=True)
            (completion_uploads/(token+'.json')).write_text(json.dumps(times))
            details = {
                'times': times,
                'candidates': {key: {v: list(f) for v, f in cand.items()} for key, cand in candidates.items()},
                'candidate_products': candidate_products,
                'order_products': order_products,
                'order_numbers': order_numbers,
                'excluded': sorted(excluded),
                'names': names
            }
            (completion_uploads/(token+'_details.json')).write_text(json.dumps(details))
            completion_rows = [
                {
                    'Order Number': order_numbers[key],
                    'Product': ', '.join(order_products.get(key, [])) or '—',
                    'Out Time': value.replace('T', ' '),
                    'Source files': ', '.join(sorted(next(iter(candidates[key].values()))))
                }
                for key, value in times.items()
            ]
            conflict_rows = [
                {
                    'Order Number': order_numbers[key],
                    'Products': ', '.join(order_products.get(key, [])) or '—',
                    'Reported completion times': '\n'.join(
                        f"{value.replace('T', ' ')} ({', '.join(sorted(files))})"
                        for value, files in sorted(candidates[key].items())),
                    'times_count': len(candidates[key]),
                    'days_count': len({value[:10] for value in candidates[key]}),
                    'candidates': [
                        {
                            'time_central': value.replace('T', ' '),
                            'time_ist': value.replace('T', ' '),
                            'files': sorted(files),
                            'files_str': ', '.join(sorted(files)),
                            'product': candidate_products.get(key, {}).get(value) or (order_products.get(key, [''])[0] if order_products.get(key) else '') or '—',
                            'display': f"{value.replace('T', ' ')} ({', '.join(sorted(files))})"
                        }
                        for value, files in sorted(candidates[key].items())
                    ]
                }
                for key in sorted(excluded)
            ]
            return jsonify(token=token,name=', '.join(names),names=names,files=len(names),orders=len(times),
                           conflicts=len(excluded),completion_rows=completion_rows,conflict_rows=conflict_rows)
        except Exception:
            return jsonify(error='Upload an ExcelReport .xlsx with Order Number and Completed Time (hours) columns.'),400

    @app.post('/api/production-report/resolve-conflicts-version')
    @app.post('/api/production-report/resolve-product-conflicts')
    @app.post('/api/production-report/resolve-conflicts')
    def resolve_conflicts():
        body = request.get_json(silent=True) or {}
        token = body.get('token')
        resolutions = body.get('resolutions') or []
        if not isinstance(token, str) or not re.fullmatch('[a-f0-9]{32}', token):
            return jsonify(error='Invalid completion upload token.'), 400
        if not isinstance(resolutions, list) or not resolutions:
            return jsonify(error='No conflict resolutions provided.'), 400

        directory = completion_uploads
        source = directory/(token+'.json')
        if not source.is_file():
            return jsonify(error='Upload session expired. Please upload the ExcelReports again.'), 404

        # Versioned moves preserve the input token so undo can reuse it for export.
        versioned = not request.path.endswith('/resolve-conflicts')
        next_token = uuid4().hex if versioned else token
        target = directory/(next_token+'.json')
        target_details = directory/(next_token+'_details.json')

        try:
            details_file = directory/(token+'_details.json')
            details = json.loads(details_file.read_text()) if details_file.is_file() else {}
            times = json.loads(source.read_text())
            order_numbers = details.get('order_numbers', {})
            candidates = details.get('candidates', {})
            candidate_products = details.get('candidate_products', {})
            order_products = details.get('order_products', {})
            excluded = set(details.get('excluded', []))

            resolved_sources = details.get('resolved_sources', {})
            product_times = details.get('product_times', {})
            for res in resolutions:
                order_num = str(res.get('order_number') or '').strip()
                key = number(order_num)
                if key not in order_numbers:
                    key = completion_order_number(order_num)
                time_ist = str(res.get('time_ist') or '').strip()
                source_file = res.get('source_file')
                if not key or not time_ist:
                    continue

                order_numbers[key] = order_num
                iso_ist = time_ist.replace(' ', 'T')
                central_time = str(res.get('time_central') or '').replace(' ', 'T')
                files = candidates.get(key, {}).get(central_time)
                if 'product' in res:
                    product = norm(res['product'])
                    expected = candidate_products.get(key, {}).get(central_time)
                    if not product or product != norm(expected):
                        return jsonify(error='Select a product with a matching reported completion time.'), 400
                    product_times.setdefault(key, {})[product] = iso_ist
                    times.pop(key, None)
                    resolved_sources[key] = sorted(set(resolved_sources.get(key, ())) | set(files or ()))
                else:
                    times[key] = iso_ist
                    product_times.pop(key, None)
                    if files or source_file:
                        resolved_sources[key] = files or [source_file]
                excluded.discard(key)

            details['times'] = times
            details['order_numbers'] = order_numbers
            details['candidates'] = candidates
            details['excluded'] = sorted(excluded)
            details['resolved_sources'] = resolved_sources
            details['product_times'] = product_times

            displayed_times = {key: value.replace('T', ' ') for key, value in times.items()}
            for key, values in product_times.items():
                labels = {norm(product): product for product in order_products.get(key, [])}
                displayed_times[key] = '\n'.join(f'{labels.get(product, product)}: {value.replace("T", " ")}'
                                                  for product, value in values.items())

            completion_rows = [
                {
                    'Order Number': order_numbers.get(key, key),
                    'Product': ', '.join(order_products.get(key, [])) if isinstance(order_products.get(key), list) else str(order_products.get(key) or '—'),
                    'Out Time': value,
                    'Source files': ', '.join(sorted(resolved_sources.get(key) or next(iter(candidates.get(key, {}).values()), ['ExcelReport.xlsx'])))
                }
                for key, value in displayed_times.items()
            ]
            conflict_rows = [
                {
                    'Order Number': order_numbers.get(key, key),
                    'Products': ', '.join(order_products.get(key, [])) if isinstance(order_products.get(key), list) else str(order_products.get(key) or '—'),
                    'Reported completion times': '\n'.join(
                        f"{val.replace('T', ' ')} ({', '.join(sorted(files))})"
                        for val, files in sorted(candidates.get(key, {}).items())
                    ),
                    'times_count': len(candidates.get(key, {})),
                    'days_count': len({val[:10] for val in candidates.get(key, {})}),
                    'candidates': [
                        {
                            'time_central': val.replace('T', ' '),
                            'time_ist': val.replace('T', ' '),
                            'files': sorted(files),
                            'files_str': ', '.join(sorted(files)),
                            'product': candidate_products.get(key, {}).get(val) or (order_products.get(key, [''])[0] if isinstance(order_products.get(key), list) and order_products.get(key) else str(order_products.get(key) or '—')),
                            'display': f"{val.replace('T', ' ')} ({', '.join(sorted(files))})"
                        }
                        for val, files in sorted(candidates.get(key, {}).items())
                    ]
                }
                for key in sorted(excluded)
            ]

            target_details.write_text(json.dumps(details))
            target.write_text(json.dumps(times))
            return jsonify(
                success=True,
                token=next_token,
                orders=len(completion_rows),
                conflicts=len(excluded),
                completion_rows=completion_rows,
                conflict_rows=conflict_rows
            )
        except Exception:
            if versioned:
                target.unlink(missing_ok=True)
                target_details.unlink(missing_ok=True)
            app.logger.exception('Could not resolve conflicts')
            return jsonify(error='Could not update conflicting orders.'), 500

    @app.get('/api/production-report')
    def production_config():
        settings=workspace.read()
        return jsonify(folder=settings.get('production_report_folder',''), previews=workspace.store.list(),
                       selected_preview_id=settings.get('sla_preview_id'),
                       revert=revert_available(settings.get('production_report_folder',''),exports))

    @app.post('/api/production-report/completion-serials')
    def completion_serials():
        body = request.get_json(silent=True) or {}
        token = body.get('token')
        if not isinstance(token, str) or not re.fullmatch('[a-f0-9]{32}', token):
            return jsonify(error='Invalid completion upload token.'), 400
        details_file = completion_uploads/(token+'_details.json')
        if not details_file.is_file():
            return jsonify(error='Upload the ExcelReports again to look up production S.No values.'), 404
        try:
            details = json.loads(details_file.read_text())
            return jsonify(serials=production_serial_numbers(
                body.get('folder', ''), details.get('order_numbers', {}),
                single_report=body.get('shared_report_path') is True))
        except ValueError as error:
            return jsonify(error=str(error)), 400
        except Exception:
            app.logger.exception('Could not read production serial numbers')
            return jsonify(error='Could not read S.No values from the production workbooks.'), 400

    @app.post('/api/production-report/<action>')
    def production_action(action):
        if action == 'resolve-conflicts':
            return resolve_conflicts()
        if action not in ('check','proceed','revert'): return jsonify(error='Unknown action'),404
        body=request.get_json(silent=True) or {}
        folder = body.get('folder', '')
        shared_report_path = body.get('shared_report_path') is True
        try:
            if not isinstance(body.get('routes',{}),dict): raise ValueError('Invalid product destinations.')
            with LOCK:
                if action=='revert':
                    checkpoint=revert_checkpoint(folder,exports,single_report=shared_report_path)
                    if not checkpoint or body.get('token')!=checkpoint['token']:
                        return jsonify(error='The restore point changed or is unavailable. Check the folder again.'),409
                    revert_excel(checkpoint)
                    return jsonify(reverted=True,revert=None,message='Excel files restored to their exact state before the latest Proceed. Added rows and status changes from that action were undone.',
                                   **refresh_reports(checkpoint['changed'].values(), shared_report_path))
                previews=workspace.store.list()
                preview_id=body.get('preview_id') or workspace.read().get('sla_preview_id') or (previews[0]['id'] if previews else None)
                if type(preview_id) is not int or preview_id<1: raise ValueError('Extract or choose a saved preview first.')
                report=load_report(preview_id)
                saved_comparison=workspace.read().get('sla_comparison_report') or {}
                completion_times = None
                product_completion_times = {}
                if body.get('completion_token'):
                    token = body['completion_token']
                    if not isinstance(token,str) or not re.fullmatch('[a-f0-9]{32}',token):
                        raise ValueError('Upload the completion report again.')
                    source = completion_uploads/(token+'.json')
                    if not source.is_file(): raise ValueError('Upload the completion report again.')
                    completion_times = json.loads(source.read_text())
                    details_file = source.with_name(token+'_details.json')
                    if details_file.is_file():
                        product_completion_times = json.loads(details_file.read_text()).get('product_times', {})
                info,result=plan(folder,report,body.get('routes'), saved_comparison.get('rows') or None,
                    body.get('status_overrides'), completion_times, body.get('export_options'),
                    product_completion_times=product_completion_times, shared_report_path=shared_report_path,
                    selected_new_orders=body.get('selected_new_orders'))
                if action=='proceed':
                    if result['unresolved']: raise ValueError('Choose destinations for all unfamiliar products, then check again.')
                    if body.get('fingerprint')!=result['fingerprint']:
                        return jsonify(error='The preview, routing or workbooks changed. Check again before proceeding.'),409
                    token=uuid4().hex
                    backups=proceed(info,exports/token,result['export_options'])
                    result.update(completed=True,backups=backups,downloads=[{'name':v['path'].name,
                        'url':f'/api/production-report/download/{token}/{kind}'} for kind,v in info.items()])
                    (exports/token/'files.json').write_text(json.dumps({k:v['path'].name for k,v in info.items()}))
                    result.update(refresh_reports((item['path'] for item in info.values()), shared_report_path))
                result['revert']=revert_available(folder,exports,single_report=shared_report_path)
                if not shared_report_path:
                    workspace.save(production_report_folder=str(Path(str(folder).strip().strip('"')).expanduser()))
                return jsonify(result)
        except (BadZipFile, InvalidFileException):
            return jsonify(error='Open the production report in Excel and save it as a valid .xlsx or .xlsm workbook.'),400
        except (ValueError,KeyError,PermissionError,OSError) as exc:
            return jsonify(error=str(exc) if not isinstance(exc,PermissionError) else 'Close the workbooks in Excel and check write permission for the folder.'),400

    @app.get('/api/production-report/download/<token>/<kind>')
    def production_download(token,kind):
        if not re.fullmatch('[a-f0-9]{32}',token) or kind not in ('report','full','co'): return jsonify(error='Download not found'),404
        folder=exports/token
        try: name=json.loads((folder/'files.json').read_text())[kind]
        except (OSError,KeyError): return jsonify(error='Download not found'),404
        return send_file(folder/name,as_attachment=True,download_name=name)
