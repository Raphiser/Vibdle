// Claude 미리보기의 고정 주소에서 Vibdle이 직접 연 임시 주소로 이동한다.
// 브라우저와 앱 사이의 Host, Origin, 세션 토큰 검사는 그대로 유지한다.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

const profile = process.argv[2];
if (!['local', 'api'].includes(profile)) throw new Error('사용법: node .claude/preview.cjs local|api');
const { port } = require('./launch.json').configurations.find((c) => c.name === 'vibdle-' + profile);
const binary = path.resolve(__dirname, '../dist/vibdle-' + profile);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibdle-preview-'));
const address = 'http://127.0.0.1:' + port;
const child = spawn(binary, [profile, 'ui'], {
  env: {
    PATH: process.env.PATH,
    HOME: home,
    VIBDLE_CONFIG_DIR: home,
    VIBDLE_KEY_STORAGE: 'memory',
    VIBDLE_AUTO_DIAGNOSE: '0',
    VIBDLE_LOCAL_BASE_URL: address + '/v1',
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});

process.on('exit', () => {
  child.kill();
  fs.rmSync(home, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(0));
child.once('error', () => {
  console.error(`실행 파일을 확인하세요. 프로젝트 루트에서 sh build.sh ${profile} 명령으로 빌드할 수 있습니다.`);
  process.exit(1);
});
child.once('exit', (code) => process.exit(code ?? 1));
createInterface({ input: child.stdout }).once('line', async (launch) => {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/\?key=[0-9a-f]{64}$/.test(launch)) throw new Error('Vibdle 실행 주소를 확인하세요.');
  // 실행 주소는 한 번만 쓸 수 있다. 받은 쿠키를 전달해 미리보기를 여러 번 열 수 있게 한다.
  const session = await fetch(launch, { redirect: 'manual' });
  const url = new URL('/', launch).href;
  const cookie = session.headers.get('set-cookie');
  if (session.status !== 303 || !cookie) throw new Error('Vibdle 실행 주소를 확인하세요.');
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/' && ['GET', 'HEAD'].includes(req.method)) {
      return res.writeHead(302, { Location: url, 'Set-Cookie': cookie }).end();
    }
    // Local은 실제 모델 서버 없이 목록 조회와 기본 대화를 확인할 수 있다.
    if (profile === 'local' && req.method === 'GET' && req.url === '/v1/models') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ data: [{ id: 'vibdle-preview', max_model_len: 32768 }] })
      );
    }
    if (profile === 'local' && req.method === 'POST' && req.url === '/v1/chat/completions') {
      req.resume();
      const content = '미리보기용 모의 응답입니다.';
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
      );
    }
    res.writeHead(404).end();
  });
  server.listen(port, '127.0.0.1', () => console.log(address + '/'));
});
