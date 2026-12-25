"""Type and paste into a real Windows console and see which questions arrive."""

import ctypes
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
import unittest

ENGINE = Path(sys.argv.pop(1)).resolve()
kernel = ctypes.WinDLL('kernel32', use_last_error=True)
HANDLE, DWORD = wintypes.HANDLE, wintypes.DWORD
kernel.CreatePseudoConsole.argtypes = [DWORD, HANDLE, HANDLE, DWORD, ctypes.POINTER(HANDLE)]
kernel.CreatePseudoConsole.restype = ctypes.c_long
kernel.ClosePseudoConsole.argtypes = [HANDLE]
kernel.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, DWORD, ctypes.c_size_t, HANDLE, ctypes.c_size_t,
                                             ctypes.c_void_p, ctypes.c_void_p]
kernel.CloseHandle.argtypes = [HANDLE]
kernel.WaitForSingleObject.argtypes = [HANDLE, DWORD]
kernel.TerminateProcess.argtypes = [HANDLE, wintypes.UINT]
kernel.GetExitCodeProcess.argtypes = [HANDLE, ctypes.POINTER(DWORD)]


class Startup(ctypes.Structure):
    _fields_ = [('cb', DWORD), ('reserved', wintypes.LPWSTR), ('desktop', wintypes.LPWSTR), ('title', wintypes.LPWSTR),
                *[(name, DWORD) for name in ('x', 'y', 'width', 'height', 'columns', 'rows', 'fill', 'flags')],
                ('show', wintypes.WORD), ('size2', wintypes.WORD), ('reserved2', ctypes.c_void_p),
                ('stdin', HANDLE), ('stdout', HANDLE), ('stderr', HANDLE), ('attributes', ctypes.c_void_p)]


class Process(ctypes.Structure):
    _fields_ = [('process', HANDLE), ('thread', HANDLE), ('id', DWORD), ('thread_id', DWORD)]


def checked(ok):
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())


def pipe():
    read, write = HANDLE(), HANDLE()
    checked(kernel.CreatePipe(ctypes.byref(read), ctypes.byref(write), None, 0))
    return read, write


class Console:
    """The same kind of console that Windows Terminal gives a program."""

    def __init__(self, command, env):
        # msvcrt is imported late so that the file can be checked elsewhere.
        import msvcrt
        child_in, ours_in = pipe()
        ours_out, child_out = pipe()
        self.console = HANDLE()
        size = (30 << 16) | 100
        if kernel.CreatePseudoConsole(size, child_in, child_out, 0, ctypes.byref(self.console)) != 0:
            raise OSError('CreatePseudoConsole failed')
        kernel.CloseHandle(child_in)
        kernel.CloseHandle(child_out)
        needed = ctypes.c_size_t()
        kernel.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(needed))
        self.attributes = ctypes.create_string_buffer(needed.value)
        checked(kernel.InitializeProcThreadAttributeList(self.attributes, 1, 0, ctypes.byref(needed)))
        checked(kernel.UpdateProcThreadAttribute(self.attributes, 0, 0x20016, self.console,
                                                 ctypes.sizeof(HANDLE), None, None))
        startup = Startup(cb=ctypes.sizeof(Startup), flags=0x100,
                          attributes=ctypes.cast(self.attributes, ctypes.c_void_p))
        block = ctypes.create_unicode_buffer(''.join(f'{k}={v}\0' for k, v in env.items()) + '\0')
        self.info = Process()
        checked(kernel.CreateProcessW(None, ctypes.create_unicode_buffer(command), None, None, False,
                                      0x80000 | 0x400, block, None, ctypes.byref(startup), ctypes.byref(self.info)))
        self.input = os.fdopen(msvcrt.open_osfhandle(ours_in.value, 0), 'wb', buffering=0)
        self.output = os.fdopen(msvcrt.open_osfhandle(ours_out.value, os.O_RDONLY), 'rb', buffering=0)
        self.screen = b''
        threading.Thread(target=self.watch, daemon=True).start()

    def watch(self):
        try:
            while data := self.output.read(65536):
                self.screen += data
        except OSError:
            pass

    def close(self):
        code = DWORD()
        if kernel.WaitForSingleObject(self.info.process, 0) != 0:
            kernel.TerminateProcess(self.info.process, 99)
        kernel.GetExitCodeProcess(self.info.process, ctypes.byref(code))
        kernel.ClosePseudoConsole(self.console)
        return code.value


class ConsoleTests(unittest.TestCase):
    def talk(self, steps):
        """Send each step after one more question was answered. Return the questions and the exit code."""
        class Echo(BaseHTTPRequestHandler):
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
                self.reply({'data': [{'id': 'demo'}]})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                self.server.calls.append(body['messages'][-1]['content'])
                self.reply({'choices': [{'message': {'content': 'OK'}, 'finish_reason': 'stop'}]})

        with ThreadingHTTPServer(('127.0.0.1', 0), Echo) as server, \
                tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as home:
            server.calls = []
            threading.Thread(target=server.serve_forever, daemon=True).start()
            env = dict(os.environ, VIBDLE_CONFIG_DIR=home, VIBDLE_AUTO_DIAGNOSE='0', VIBDLE_KEY_STORAGE='memory',
                       VIBDLE_LOCAL_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1')
            console = Console(f'"{ENGINE}" local chat demo', env)

            def screen():
                return re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]', '',
                              console.screen.decode(errors='replace'))

            def wait(ready, limit=20):
                end = time.monotonic() + limit
                while not ready():
                    self.assertLess(time.monotonic(), end, (server.calls, screen()))
                    time.sleep(0.05)

            try:
                wait(lambda: '나 >' in screen())
                for count, chunks in enumerate(steps):
                    time.sleep(0.5)
                    for keys in chunks:
                        console.input.write(keys.encode())
                        time.sleep(0.02)
                    if count + 1 < len(steps):
                        wait(lambda: len(server.calls) > count)
                        time.sleep(0.5)
                wait(lambda: kernel.WaitForSingleObject(console.info.process, 0) == 0)
            finally:
                code = console.close()
                server.shutdown()
            return server.calls, code

    def test_a_paste_is_one_question(self):
        long = '\r'.join(f'{n}번째 줄 ' + '가나다 ' * 20 for n in range(1, 60))
        parts = [long[at:at + 700] for at in range(0, len(long), 700)]
        steps = [
            ['한 줄 질문\r'],
            ['첫 줄\r둘째 줄\r\r넷째 줄', ' 끝\r'],
            ['마지막 줄도\r줄바꿈으로 끝나는 글\r'],
            [*parts, '\r'],
            ['안녕핫\x7f하세요\r'],
            ['/quit\r'],
        ]
        calls, code = self.talk(steps)
        self.assertEqual(calls[:3], ['한 줄 질문', '첫 줄\n둘째 줄\n\n넷째 줄 끝', '마지막 줄도\n줄바꿈으로 끝나는 글'])
        self.assertEqual([line.rstrip() for line in calls[3].split('\n')], [line.rstrip() for line in long.split('\r')])
        self.assertEqual(calls[4:], ['안녕하세요'])
        self.assertEqual(code, 0)

    def test_one_long_line_arrives_whole(self):
        long = '가나다 ' * 1500 + '끝'
        calls, _ = self.talk([[*(long[at:at + 700] for at in range(0, len(long), 700)), '\r'], ['/quit\r']])
        self.assertEqual(calls, [long])


if __name__ == '__main__':
    unittest.main(verbosity=2)
