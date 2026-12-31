"""Desktop clarification checks and per-TitleVision-login history."""
from datetime import datetime, timedelta, timezone
import json
import os
import re
import sqlite3
import threading
import time

from flask import jsonify, request


DEFAULTS = {'mode': 'off', 'minutes': 10, 'times': [], 'headless': True}
IST = timezone(timedelta(hours=5, minutes=30))


def settings(value):
    if not isinstance(value, dict) or value.get('mode') not in ('off', 'interval', 'daily'):
        raise ValueError('Choose a check schedule.')
    minutes, times = value.get('minutes'), value.get('times')
    if type(minutes) is not int or not 1 <= minutes <= 1440:
        raise ValueError('Choose an interval of 1 to 1440 minutes.')
    if type(value.get('headless')) is not bool:
        raise ValueError('Choose a browser mode.')
    if (not isinstance(times, list) or (value['mode'] == 'daily' and not times)
            or any(not isinstance(t, str) or not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d', t) for t in times)):
        raise ValueError('Enter daily times in HH:MM format.')
    return dict(mode=value['mode'], minutes=minutes, times=sorted(set(times)), headless=value['headless'])


def next_check(config, now):
    if config['mode'] == 'off':
        return None
    if config['mode'] == 'interval':
        return now + config['minutes'] * 60000
    local = datetime.fromtimestamp(now / 1000, IST)
    runs = []
    for value in config['times']:
        hour, minute = map(int, value.split(':'))
        run = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
        runs.append(run if run > local else run + timedelta(days=1))
    return int(min(runs).timestamp() * 1000)


def public_cycle(row):
    """Compute both outcomes from original portal events, including pre-upgrade history."""
    result = {key: row.get(key) for key in ('number', 'product', 'cycleId', 'arrival', 'out', 'received',
                                            'sla', 'completed', 'reason', 'issue', 'firstComment', 'replyComment', 'runGroup',
                                            'active', 'cancelled')}
    sent, received, completed, deadline = (result[key] for key in ('out', 'received', 'completed', 'sla'))
    if not sent or (received and received < sent):
        received = result['received'] = None
        result['issue'] = result['issue'] or 'Check the clarification event times in TitleVision.'
    if not received:
        completed = result['completed'] = None
        result['replyComment'] = None
    if completed and completed < received:
        completed = result['completed'] = None
        result['issue'] = 'Completed Time precedes In Time. Check the order history.'

    def status(event):
        if not event or not deadline:
            return None
        return 'SLA Positive' if event <= deadline else 'SLA Negative'

    receipt, completion = status(received), status(completed)
    return dict(result, receiptStatus=receipt, completionStatus=completion,
                remainingMs=deadline-received if deadline and received else None,
                waiting=bool(sent and not row.get('received') and not row.get('cancelled') and not row.get('completed')
                             and not row.get('closedCycle') and row.get('replyPending', not row.get('issue'))),
                missed=receipt == 'SLA Positive' and completion == 'SLA Negative',
                completedWithin=receipt == 'SLA Positive' and completion == 'SLA Positive')


def now_ms():
    return time.time_ns() // 1_000_000


def classify_orders(previous, rows):
    """Compare distinct queued orders, excluding retained history from both sets."""
    # Older snapshots did not store queue membership. Use open cycles for the first comparison.
    existing = {r['number'].strip().casefold() for r in previous
                if r.get('active', not (r.get('received') or r.get('completed') or r.get('cancelled')))}
    result = []
    for row in rows:
        group = None
        if row.get('active'):
            group = 'existing' if row['number'].strip().casefold() in existing else 'new'
        updated = dict(row)
        updated.pop('runGroup', None)
        if group:
            updated['runGroup'] = group
        result.append(updated)
    return result


class ClarificationMonitor:
    def __init__(self, store, portal, maintenance):
        self.store = store
        self.portal = portal
        self.maintenance = maintenance
        self.login = os.getenv('DATATRACE_USERNAME', '').strip().casefold()
        self.running = False
        self.started = None
        self.automatic = False
        self.restore()

    def restore(self):
        with self.store.connect() as db:
            db.execute('CREATE TABLE IF NOT EXISTS clarification_monitor (login TEXT PRIMARY KEY, data TEXT NOT NULL)')
            saved = db.execute('SELECT data FROM clarification_monitor WHERE login=?', (self.login,)).fetchone()
        self.data = json.loads(saved[0]) if saved else dict(config=DEFAULTS, rows=[], due=None, last=None, error='')

    def save(self, **changes):
        updated = {**self.data, **changes}
        with self.store.connect() as db:
            db.execute('INSERT OR REPLACE INTO clarification_monitor (login,data) VALUES (?,?)',
                       (self.login, json.dumps(updated)))
        self.data = updated

    def available(self):
        return bool(self.login and os.getenv('DATATRACE_PASSWORD') and os.getenv('DATATRACE_EXTRACTOR_DIR')
                    and os.getenv('DATATRACE_CONNECTION_RECOVERY') != '1')

    def snapshot(self):
        rows = [public_cycle(row) for row in self.data['rows']]
        return {**self.data, 'rows': rows, 'running': self.running, 'available': self.available(),
                'started': self.started, 'automatic': self.automatic if self.running else self.data.get('automatic'),
                'error': '' if self.running else self.data['error']}

    def configure(self, value):
        config = settings(value)
        if config['mode'] != 'off' and not self.available():
            raise ValueError('Save your TitleVision username and password in Settings first.')
        self.save(config=config, due=next_check(config, now_ms()))

    def start(self, automatic=False):
        with self.portal.lock:
            now = now_ms()
            if automatic and (not self.data['due'] or self.data['due'] > now or not self.available()):
                return
            if not self.available():
                raise ValueError('Save your TitleVision username and password in Settings first.')
            if self.running or self.maintenance.is_set() or self.portal.busy or self.portal.writing:
                if automatic:
                    return
                raise RuntimeError('A TitleVision operation is running. Try again when it finishes.')
            config = self.data['config']
            self.running = True
            self.started = now
            self.automatic = automatic
            self.portal.commands += 1
            try:
                if automatic:
                    self.save(due=next_check(config, now))
                threading.Thread(target=self.run, args=(config['headless'],), daemon=True).start()
            except (RuntimeError, OSError, sqlite3.Error):
                self.running = False
                self.started = None
                self.portal.commands -= 1
                raise

    def run(self, headless):
        start = time.monotonic()
        try:
            rows = self.portal.request('clarifications', {'headless': headless, 'rows': self.data['rows']})
            if not isinstance(rows, list):
                raise RuntimeError('Incomplete clarification check. Try again.')
            changes = dict(rows=classify_orders(self.data['rows'], rows), last=now_ms(), error='')
        except Exception as error:
            changes = dict(error=str(error)[:400] or 'Clarification check failed.')
        with self.portal.lock:
            try:
                self.save(**changes, duration=round((time.monotonic()-start)*1000), automatic=self.automatic)
                if not self.automatic and 'last' in changes and os.getenv('DATATRACE_DESKTOP') == '1':
                    # Notify Electron only after committing. No order data or credentials on stdout.
                    print(f"DATATRACE_CLARIFICATIONS {changes['last']}", flush=True)
            except (OSError, sqlite3.Error):
                self.data['error'] = 'Could not save this check. Check available disk space.'
            finally:
                self.running = False
                self.started = None
                self.portal.commands -= 1


def register_clarifications(app, store, portal, maintenance):
    monitor = ClarificationMonitor(store, portal, maintenance)

    @app.route('/api/desktop/clarifications', methods=['GET', 'POST'])
    def clarifications():
        with portal.lock:
            if maintenance.is_set():
                return jsonify(error='Workspace maintenance is running.'), 409
            if request.method == 'POST':
                data = request.get_json(silent=True)
                try:
                    if data == {'action': 'check'}:
                        monitor.start()
                    else:
                        monitor.configure(data)
                except ValueError as error:
                    return jsonify(error=str(error)), 400
                except RuntimeError as error:
                    return jsonify(error=str(error)), 409
                except (OSError, sqlite3.Error):
                    return jsonify(error='Could not save clarification settings.'), 503
            return jsonify(monitor.snapshot())

    return monitor
