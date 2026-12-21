#!/bin/zsh
if ! cd "${0:A:h}"; then
  print -u2 'Vibdle 폴더를 열 수 없습니다.'
  read -r '?Enter 키로 종료'
  exit 1
fi
if [[ ! -x ./dist/vibdle-api ]]; then
  print '실행 파일이 없습니다. 터미널에서 ./build.sh api 명령을 실행하세요.'
  read -r '?Enter 키로 종료'
  exit 1
fi
print 'Vibdle by Raphiser · API  /  OpenRouter (첫 실행) · OpenAI · Anthropic'
print '본인의 API 키로 외부 서비스를 사용합니다. 폐쇄망 내부 자료나 민감한 내용을 입력하지 마세요.'
print '생성형 AI로 답변을 작성합니다. 중요한 내용은 원문과 대조하세요.'
print '서버를 종료하려면 이 창에서 Ctrl+C를 누르세요.'
exec ./dist/vibdle-api api ui --open
