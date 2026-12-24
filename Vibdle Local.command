#!/bin/zsh
if ! cd "${0:A:h}"; then
  print -u2 'Vibdle 폴더를 열 수 없습니다.'
  read -r '?Enter 키로 종료'
  exit 1
fi
if [[ ! -x ./dist/vibdle-local ]]; then
  print '실행 파일이 없습니다. 압축을 푼 폴더의 dist 폴더를 이 파일 옆에 두고 다시 실행하세요.'
  print '소스 코드를 내려받았다면 터미널에서 ./build.sh local 명령을 먼저 실행하세요.'
  read -r '?Enter 키로 종료'
  exit 1
fi
print 'Vibdle by Raphiser · Local  /  폐쇄망 LLM · vLLM / SGLang'
print '연결이 필요하면 왼쪽 위 메뉴를 열고 사내 AI 연결에서 담당자에게 받은 서버 주소를 입력하세요.'
print '생성형 AI로 답변을 작성합니다. 중요한 내용은 원문과 대조하세요.'
print '서버를 종료하려면 이 창에서 Ctrl+C를 누르세요.'
exec ./dist/vibdle-local local ui --open
