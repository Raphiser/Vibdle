"""Exercise interactive /resume on a real PTY with isolated, local-only data."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import pty
import subprocess
import sys
import tempfile
import threading
import unittest

ENGINE = Path(sys.argv.pop(1) if len(sys.argv) > 1 else 'dist/vibdle-local').resolve()


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, value):
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.reply({'data': [{'id': model} for model in self.server.models]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.calls.append(body['model'])
        self.reply({'choices': [{'message': {'content': 'M2'}, 'finish_reason': 'stop'}]})


class ResumeTests(unittest.TestCase):
    def test_resume(self):
        with ThreadingHTTPServer(('127.0.0.1', 0), Mock) as server, tempfile.TemporaryDirectory() as home:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            archive = Path(home) / 'local/conversations-v1.json'
            archive.parent.mkdir()
            env = dict(HOME=home, PATH=os.environ['PATH'], VIBDLE_CONFIG_DIR=home,
                       VIBDLE_LOCAL_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',
                       VIBDLE_AUTO_DIAGNOSE='0', VIBDLE_KEY_STORAGE='memory')
            for current, available in [('demo', True), ('other', True), ('other', False)]:
                with self.subTest(current=current, available=available):
                    server.calls = []
                    server.models = ['demo', 'other'] if available else ['other']
                    turn = dict(kind='chat', source='cli', model='demo', prompt='hello',
                                reply='M1', truncated=True, responseStatus='truncated')
                    chat = dict(id='test', title='Example', entries=[turn])
                    original = json.dumps(dict(activeId='test', chats=[dict(version=1, chat=chat)]))
                    archive.write_text(original)
                    master, slave = pty.openpty()
                    try:
                        os.write(master, b'/history\n/resume 1\n/continue\n/quit\n')
                        result = subprocess.run([ENGINE, 'local', 'chat', current], stdin=slave, env=env,
                                                capture_output=True, text=True, timeout=15, check=True)
                    finally:
                        os.close(slave)
                        os.close(master)
                    self.assertEqual(server.calls, ['demo'] if available else [])
                    self.assertIn('생성형 AI', result.stderr)
                    if available:
                        self.assertIn('AI 생성 > M2', result.stdout)
                        saved = json.loads(archive.read_text())['chats'][0]['chat']['entries']
                        self.assertEqual(saved, [dict(turn, reply='M1M2', truncated=False, responseStatus='complete')])
                    else:
                        self.assertIn('이어쓰기를 보류', result.stderr)
                        self.assertEqual(archive.read_text(), original)
            server.shutdown()

    def test_chat_survives_errors(self):
        class Failing(Mock):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                self.server.calls.append(body['messages'][-1]['content'])
                if len(self.server.calls) == 1:
                    self.send_error(401)
                else:
                    self.reply({'choices': [{'message': {'content': 'M2'}, 'finish_reason': 'stop'}]})

        with ThreadingHTTPServer(('127.0.0.1', 0), Failing) as server, tempfile.TemporaryDirectory() as home:
            server.calls, server.models = [], ['demo']
            threading.Thread(target=server.serve_forever, daemon=True).start()
            env = dict(HOME=home, PATH=os.environ['PATH'], VIBDLE_CONFIG_DIR=home, TMPDIR=home,
                       VIBDLE_LOCAL_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',
                       VIBDLE_AUTO_DIAGNOSE='0', VIBDLE_KEY_STORAGE='memory')
            master, slave = pty.openpty()
            try:
                os.write(master, b'first\n\n/unknown\nsecond\n/quit\n')
                result = subprocess.run([ENGINE, 'local', 'chat', 'demo'], stdin=slave, env=env,
                                        capture_output=True, text=True, timeout=15, check=True)
            finally:
                os.close(slave)
                os.close(master)
            self.assertEqual(server.calls, ['first', 'second'])
            self.assertIn('HTTP 401', result.stderr)
            self.assertIn('/unknown', result.stderr)
            self.assertIn('AI 생성 > M2', result.stdout)
            server.shutdown()


if __name__ == '__main__':
    unittest.main()
