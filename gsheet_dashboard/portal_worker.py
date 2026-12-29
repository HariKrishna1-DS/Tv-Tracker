"""One desktop-owned TitleVision process for capture and reviewed ETA work."""
from concurrent.futures import Future, TimeoutError
import json
import os
from pathlib import Path
import subprocess
import threading
import time
import uuid

from datatrace_sync import CaptureCancelled


class PortalWorker:
    def __init__(self, workspace):
        self.workspace = workspace
        self.lock = threading.RLock()
        self.pending = {}
        self.process = None
        self.active = False
        self.writing = False
        self.commands = 0
        self.send_lock = threading.Lock()
        self.summary = ''
        self.schedule_file = workspace / 'eta-schedule.json'
        try:
            saved = json.loads(self.schedule_file.read_text(encoding='utf-8'))
            self.schedule = self.validate_schedule(saved)
        except (OSError, ValueError, TypeError):
            self.schedule = {'mode': 'sla', 'minutes': 0}
        self.due = 0
        self.on_hold = False

    @staticmethod
    def validate_schedule(value):
        if (not isinstance(value, dict) or value.get('mode') not in ('sla', 'ground')
                or type(value.get('minutes')) is not int or value['minutes'] not in (0, 15, 30, 60)):
            raise ValueError('Choose an ETA queue and refresh interval.')
        return {'mode': value['mode'], 'minutes': value['minutes']}

    def configure(self, value):
        schedule = self.validate_schedule(value)
        if schedule['minutes'] and not self.can_schedule():
            raise ValueError('Save your TitleVision username and password and turn on Headless in desktop settings first.')
        with self.lock:
            temp = self.schedule_file.with_suffix('.tmp')
            temp.write_text(json.dumps(schedule), encoding='utf-8')
            temp.replace(self.schedule_file)
            self.schedule = schedule
            self.due = 0
            self.on_hold = False

    @staticmethod
    def can_schedule():
        return bool(os.getenv('DATATRACE_USERNAME') and os.getenv('DATATRACE_PASSWORD')
                    and os.getenv('DATATRACE_HEADLESS') == 'true'
                    and os.getenv('DATATRACE_CONNECTION_RECOVERY') != '1')

    def tick(self, maintenance):
        # No UI timers or Google connection needed. A tick can only request a read.
        with self.lock:
            minutes = self.schedule['minutes']
            if (not minutes or maintenance.is_set() or self.busy or
                    time.monotonic() < self.due or not self.can_schedule()):
                return
            schedule = self.schedule
            self.commands += 1
            self.due = time.monotonic() + minutes * 60
        try:
            result = self.request('preview-if-idle', schedule['mode'])
            with self.lock:
                if schedule is self.schedule:
                    self.on_hold = result == 'held'
                    if self.on_hold:
                        self.due = time.monotonic() + 30
        finally:
            with self.lock:
                self.commands -= 1

    @property
    def busy(self):
        with self.lock:
            return self.active or self.commands > 0

    def start(self):
        env = os.environ.copy()
        for key in ('GOOGLE_SERVICE_ACCOUNT_JSON', 'GOOGLE_APPLICATION_CREDENTIALS', 'DATATRACE_DESKTOP_TOKEN'):
            env.pop(key, None)
        env.update(ELECTRON_RUN_AS_NODE='1', DATATRACE_DATA_DIR=str(self.workspace))
        folder = Path(env['DATATRACE_EXTRACTOR_DIR'])
        self.process = subprocess.Popen(
            [env['DATATRACE_NODE_EXECUTABLE'], str(folder / 'eta' / 'worker.js')],
            cwd=folder, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        threading.Thread(target=self.read, args=(self.process,), daemon=True).start()

    def read(self, child):
        try:
            for line in child.stdout:
                reply = json.loads(line)
                with self.lock:
                    if self.process is not child:
                        return
                    if 'summary' in reply:
                        self.summary = reply['summary']
                        continue
                    if 'active' in reply:
                        self.active = reply['active']
                        self.writing = reply['writing']
                        continue
                    future = self.pending.pop(reply['id'], None)
                if future:
                    future.set_result(reply)
        finally:
            with self.lock:
                if self.process is child:
                    self.process = None
                    self.summary = 'Check history' if self.writing else 'Disconnected'
                    self.active = self.writing = False
                    for future in self.pending.values():
                        future.set_exception(RuntimeError('TitleVision worker stopped. Check History before retrying.'))
                    self.pending.clear()
            child.stdin.close()
            child.stdout.close()
            child.wait()

    def send(self, child, message):
        # Large workbook requests can fill the pipe. Keep the reply reader unblocked.
        line = (json.dumps(message, ensure_ascii=False) + '\n').encode('utf-8')
        with self.send_lock:
            child.stdin.write(line)
            child.stdin.flush()

    def request(self, kind, data=None, cancel=None):
        key = uuid.uuid4().hex
        future = Future()
        cancelled = False
        deadline = time.monotonic() + (900 if kind in ('capture', 'clarifications') else 180)
        try:
            with self.lock:
                if self.process is None:
                    self.start()
                self.pending[key] = future
                child = self.process
            self.send(child, dict(id=key, kind=kind, data=data))
            while True:
                try:
                    response = future.result(timeout=0.25)
                    break
                except TimeoutError:
                    if cancel and cancel.is_set() and not cancelled:
                        self.send(child, dict(kind='cancel', target=key))
                        cancelled = True
                    if time.monotonic() > deadline:
                        if kind in ('capture', 'clarifications'):
                            self.send(child, dict(kind='cancel', target=key))
                        raise RuntimeError('Portal request timed out. Check the current operation before retrying.')
            if cancelled:
                raise CaptureCancelled()
            if response.get('error'):
                raise RuntimeError(response['error'])
            return response['result']
        finally:
            with self.lock:
                self.pending.pop(key, None)

    def capture(self, cancel_event):
        return self.request('capture', cancel=cancel_event)

    def close(self):
        with self.lock:
            if self.process:
                self.process.stdin.close()
