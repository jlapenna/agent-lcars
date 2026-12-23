#!/usr/bin/env bash
# Exercise the exact workflow shell with real curl against a bounded loopback
# HTTP fixture. Auth/Work API enforcement is covered at the actual router.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 - <<'PY'
import json, os, pathlib, subprocess, tempfile, textwrap, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

workflow = pathlib.Path('.github/workflows/work-create.yml').read_text()
script = textwrap.dedent(workflow.split('        run: |\n', 1)[1])
syntax = subprocess.run(['bash', '-n'], input=script, text=True, capture_output=True)
assert syntax.returncode == 0, syntax.stderr
cases = [
    ('success', 200, {'revision': 7}, 200, 0),
    ('historical-revision-zero', 200, {'revision': 0}, 200, 0),
    ('stale', 200, {'revision': 7}, 409, 1),
    ('missing-schedule', 404, {'message': 'No such schedule'}, 200, 1),
    ('missing-revision', 200, {}, 200, 1),
    ('fractional-revision', 200, {'revision': 1.5}, 200, 1),
]
delete_cases = [
    ('delete-disabled', 200, {'revision': 7, 'enabled': False}, 200, 0),
    ('delete-revision-zero', 200, {'revision': 0, 'enabled': False}, 200, 0),
    ('delete-stale', 200, {'revision': 7, 'enabled': False}, 409, 1),
    ('delete-forbidden', 200, {'revision': 7, 'enabled': False}, 403, 1),
    ('delete-active', 200, {'revision': 7, 'enabled': True}, 200, 1),
    ('delete-unknown-state', 200, {'revision': 7}, 200, 1),
    ('delete-missing-revision', 200, {'enabled': False}, 200, 1),
]
for action, name, read_status, read_body, post_status, want_exit in [
    *[('schedule-disable', *case) for case in cases],
    *[('schedule-delete', *case) for case in delete_cases],
]:
    calls = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args): pass
        def reply(self, status, payload):
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())
        def do_GET(self):
            calls.append(('GET', self.path, None))
            self.reply(read_status, read_body)
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', '0'))))
            calls.append(('POST', self.path, body))
            self.reply(post_status, {'enabled': False} if post_status == 200 else {'message': 'Schedule changed'})
        def do_DELETE(self):
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', '0'))))
            calls.append(('DELETE', self.path, body))
            self.reply(post_status, {'deleted': True} if post_status == 200 else {'message': 'Deletion refused'})
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with tempfile.TemporaryDirectory() as directory:
            summary = pathlib.Path(directory) / 'summary'
            env = dict(os.environ, ACTION=action, BEARER='fixture-not-a-credential',
                       CONSOLE_URL=f'http://127.0.0.1:{server.server_port}',
                       ITEM_ID='01J5Z3K9QX8F0N2B4V6C8D1E3G', GITHUB_STEP_SUMMARY=str(summary),
                       TMPDIR=directory)
            result = subprocess.run(['bash'], input=script, text=True, env=env, capture_output=True, timeout=10)
            assert result.returncode == want_exit, (name, result.stdout, result.stderr)
            prefix = '/api/work/v1/schedules/01J5Z3K9QX8F0N2B4V6C8D1E3G'
            assert calls[0] == ('GET', prefix, None), (name, calls)
            should_mutate = read_status == 200 and type(read_body.get('revision')) is int
            if action == 'schedule-delete':
                should_mutate = should_mutate and read_body.get('enabled') is False
            assert len(calls) == (2 if should_mutate else 1), (name, calls)
            if should_mutate:
                method, path = ('DELETE', prefix) if action == 'schedule-delete' else ('POST', prefix + '/disable')
                assert calls[1] == (method, path, {'expectedRevision': read_body['revision']}), (name, calls)
            if want_exit:
                assert not summary.exists(), (name, summary.read_text())
                assert '::error::' in result.stdout, (name, result.stdout)
            else:
                assert action in summary.read_text(), name
            print('PASS', name)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
PY
