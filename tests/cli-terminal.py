"""Exercise interactive /resume on a real PTY with isolated, local-only data."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import pty
import select
import signal
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unittest

ENGINE = Path(sys.argv.pop(1) if len(sys.argv) > 1 else 'dist/vibdle-local').resolve()


# A test started in the background would pass on an ignored Ctrl+C.
signal.signal(signal.SIGINT, signal.default_int_handler)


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

    def talk(self, steps, args=('chat', 'demo'), models=('demo',)):
        """Type each step after its prompt appears. Return the questions, the screen and the exit code."""
        class Echo(Mock):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                self.server.calls.append((body['model'], body['messages'][-1]['content']))
                self.reply({'choices': [{'message': {'content': '답변'}, 'finish_reason': 'stop'}]})

        with ThreadingHTTPServer(('127.0.0.1', 0), Echo) as server, tempfile.TemporaryDirectory() as home:
            server.calls, server.models = [], list(models)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            env = dict(HOME=home, PATH=os.environ['PATH'], VIBDLE_CONFIG_DIR=home, TMPDIR=home, TERM='xterm',
                       VIBDLE_LOCAL_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',
                       VIBDLE_AUTO_DIAGNOSE='0', VIBDLE_KEY_STORAGE='memory')
            master, slave = pty.openpty()
            before = termios.tcgetattr(slave)
            process = subprocess.Popen([ENGINE, 'local', *args], stdin=slave, stdout=slave, stderr=slave,
                                       env=env, start_new_session=True)
            screen, seen = b'', 0

            def read(until, limit=15):
                nonlocal screen, seen
                end = time.monotonic() + limit
                while until not in screen[seen:]:
                    self.assertLess(time.monotonic(), end, screen.decode(errors='replace'))
                    if select.select([master], [], [], 0.1)[0]:
                        screen += os.read(master, 65536)
                seen = screen.index(until, seen) + len(until)

            try:
                for prompt, keys in steps:
                    # Editing a line shows its prompt again without this mark.
                    read(b'\x1b[?2004h' + prompt.encode())
                    # A terminal shows what it was given before it takes more.
                    for at in range(0, len(keys), 256):
                        os.write(master, keys[at:at + 256])
                        while select.select([master], [], [], 0.02)[0]:
                            screen += os.read(master, 65536)
                end = time.monotonic() + 15
                while process.poll() is None:
                    self.assertLess(time.monotonic(), end, screen.decode(errors='replace'))
                    if select.select([master], [], [], 0.1)[0]:
                        screen += os.read(master, 65536)
                while select.select([master], [], [], 0.1)[0]:
                    screen += os.read(master, 65536)
                # The shell gets its terminal back as it was.
                after = termios.tcgetattr(slave)
                # The system marks waiting input itself.
                after[3] &= ~getattr(termios, 'PENDIN', 0x20000000)
                self.assertEqual(after[:4], before[:4])
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
                os.close(slave)
                os.close(master)
                server.shutdown()
            return server.calls, screen.decode(errors='replace'), process.returncode

    def test_long_and_pasted_questions_arrive_whole(self):
        me = '나 > '
        long = '가나다 ' * 700 + '끝'
        pasted = '첫 줄\n둘째 줄\n\n넷째 줄'
        calls, screen, code = self.talk([
            (me, long.encode() + b'\r'),
            (me, b'\x1b[200~' + pasted.replace('\n', '\r').encode() + b'\x1b[201~ \xeb\x81\x9d\r'),
            (me, '안녕핫'.encode() + b'\x7f' + '하세요'.encode() + b'\x1b[A\r'),
            (me, '지울 말'.encode() + b'\x15' + '남길 말 버릴'.encode() + b'\x17\r'),
            (me, b'\x04'),
        ])
        self.assertEqual([text for _, text in calls], [long, pasted + ' 끝', '안녕하세요', '남길 말'])
        self.assertEqual(code, 0)
        self.assertEqual(screen.count('\x1b[?2004h'), screen.count('\x1b[?2004l'))

    def test_a_bad_byte_or_a_mistyped_command_does_not_reach_the_model(self):
        me = '나 > '
        calls, screen, code = self.talk([
            (me, b'\xff\xfe\r'), (me, '/help 저장\r'.encode()), (me, b'/\r'),
            (me, '/etc/hosts 설명\r'.encode()), (me, b'/quit\r'),
        ])
        self.assertEqual([text for _, text in calls], ['/etc/hosts 설명'])
        self.assertIn('UTF-8', screen)
        self.assertEqual(code, 0)

    def test_control_c_stops_and_restores_the_terminal(self):
        calls, _, code = self.talk([('나 > ', '쓰던 말'.encode() + b'\x03')])
        self.assertEqual((calls, code), ([], -2))

    def test_a_model_is_chosen_by_number_or_checked_name(self):
        pick, me = '모델 번호 또는 ID > ', '나 > '
        models = ['alpha', 'beta']
        for keys in [[b'2\r'], [b'9\r', b'beta\r'], [b'bata\r', b'2\r']]:
            with self.subTest(keys=keys):
                calls, screen, _ = self.talk(
                    [(pick, key) for key in keys] + [(me, '질문\r'.encode()), (me, b'/quit\r')], ('chat',), models)
                self.assertEqual(calls, [('beta', '질문')])
                self.assertIn('1. alpha', screen)


if __name__ == '__main__':
    unittest.main()
