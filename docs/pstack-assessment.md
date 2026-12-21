# Vibdle에 pstack의 위임과 리뷰 절차를 적용하는 방법

[검토한 pstack 버전](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/.cursor-plugin/plugin.json)은 0.15.51이다. 아래 내용은 도입 검토안이다. 설치된 스킬, 설정, 바이너리는 변경하지 않았다.

**추천**  자동 실행의 메인 에이전트에 작업 범위와 완료 기준을 정하는 짧은 지침을 기본 적용한다. 별도 검토가 필요한 업무에만 리뷰 단계를 추가한다. 코드를 변경할 수 있는 권한과 외부 서비스에 쓰는 권한은 스킬과 분리한다.

> 이 문서는 도입 전 분석을 보존한다. 현재 기본 스킬과 심층 검증의 실제 동작은 [실행 모드](../README.md#실행-모드)를 참고한다.

## 원본이 하는 일과 Vibdle의 차이

| 항목 | pstack에서 확인한 동작 | Vibdle에 필요한 작업 |
| --- | --- | --- |
| [poteto-mode](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/poteto-mode/SKILL.md) | 사용자가 선택한 모드가 작업별 절차와 하위 스킬을 불러온다. 원본은 자동 호출을 끄는 메타데이터를 갖는다. | 공통 지침은 계획 전에 적용하고, 원본과 같은 전체 절차는 별도 선택 모드로 둔다. |
| [위임](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/poteto-mode/playbooks/feature.md)과 [swarm](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/swarm/SKILL.md) | 메인이 설계와 검증 책임을 갖고, 독립 작업에 목표·범위·완료 조건·보고 형식을 지정한다. 공유 파일을 쓰는 작업은 충돌을 피한다. | 독립 작업을 실행하는 대기열은 이미 있다. 선행 작업과 결과 참조, 쓰기 대상이 겹치는 경우의 순서 제어가 필요하다. |
| [주석 검토](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/agents/comment-sicko.md)와 [후속 조치](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/no-comments/SKILL.md) | 전담 검토자가 불필요한 설명과 구조 개선 대상을 찾는다. 상위 에이전트가 근거와 예외를 확인한다. | 입력으로 받은 코드의 행별 제안은 가능하다. 자동 삭제는 기본값에서 제외한다. 라이선스, 공개 API 계약, 외부 제약, 폐쇄망 운영 안전 규칙은 보존한다. |
| [interrogate](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/interrogate/SKILL.md) | 독립 검토자가 반례를 실행하고 메인이 재현한다. 같은 원인의 결함은 묶는다. 이 단계는 수정하지 않는다. | 실행 명령이나 도구의 실제 결과를 보관하고 재검증하는 단계가 필요하다. 실행할 수 없는 지적은 검증 대기로 표시한다. |
| [arena](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/arena/SKILL.md) | 같은 과제에 여러 후보를 만들고 사전 기준으로 비교한다. 별도 모델의 평가를 대조한다. | 폐쇄망 설정에서는 동일 모델의 분리된 문맥으로 대안 비교가 가능하다. 서로 다른 모델의 독립 검토와 동일한 신뢰도를 가정하지 않는다. |
| [결정 기록](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/show-me-your-work/SKILL.md)과 [PR 의견 처리](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/poteto-mode/playbooks/babysit.md) | 주요 결정과 이유, 근거 위치, 결과를 남긴다. PR 의견은 코드에 대조한다. | 작업 카드에 근거를 남긴다. GitHub에 게시하거나 답글을 달려면 해당 API 권한과 쓰기 승인 절차를 별도로 연결한다. |

## 실제 호환성 시험

격리한 임시 설정에서 원본 `poteto-mode`, `swarm`, `no-comments`, `interrogate`, `arena`, `show-me-your-work`의 SKILL.md를 읽었다. `worker.md`에는 참조 여부를 구별할 표식을 두었다. `dist/vibdle-local extensions`가 6개를 모두 인식했다. 이어서 `work`를 호출하고 로컬 모의 서버가 `poteto-mode`를 지정한 작업 1개를 반환하도록 했다.

| 관찰한 요청 | 스킬 이름과 설명 목록 | 선택한 모드 본문 | worker.md와 하위 스킬 자동 로드 |
| --- | --- | --- | --- |
| 메인 계획 | 있음 | 없음 | 없음 |
| 작업 실행 | 없음 | 있음 | 없음 |
| 최종 취합 | 없음 | 있음 | 없음 |

이 시험은 입력 전달 위치를 검증했다. 실제 Qwen의 계획 품질, 리뷰 정확도, 처리 시간과 토큰 절감 효과는 측정하지 않았다.

[스킬 헤더와 목록](../src/extensions.rs)은 이름과 설명을 사용한다. [계획과 실행](../src/work.rs)은 모델이 고른 스킬 본문을 작업 및 최종 취합에 넣는다. 즉 이 파일만 설치해도 메인이 위임 방식을 바꾸지는 않는다. 원본의 `disable-model-invocation`도 현재 반영되지 않는다. 작업 하나당 스킬 하나와 MCP 호출 하나를 지정할 수 있다. [동시 실행 제한](../src/agents.rs)은 기존 3개를 유지한다.

## 권장 도입 순서

1. **메인 계획과 작업 보고**  계획 전에 짧은 기본 지침을 넣는다. 각 작업에 목표, 범위, 완료 기준, 결과 형식을 정한다. 실행 결과는 성공, 문제 발견, 검증 불가로 나누고 근거의 출처를 표시한다. 실행에 실패한 작업은 완료로 합산하지 않는다. 이 단계는 기존 모델 호출 안에서 처리할 수 있다.
2. **독립 리뷰**  결과가 나온 뒤 새 문맥의 검토자에게 원 요청, 검토 대상, 근거만 전달한다. 실행자와 검토자가 같은 3개 슬롯을 쓴다. 단순 질의에는 추가 호출을 붙이지 않는다. 예를 들어 작업 3개라면 기존 계획 1회, 작업 3회, 취합 1회에 검토 1회를 더해 총 6회다. 재시도와 도구 호출은 제외한 계산이다.
3. **실행으로 재검증**  허용된 읽기 전용 도구, 격리된 테스트 실행 환경, 결과 저장 기능을 연결한다. 도구가 반환한 값과 모델이 작성한 설명을 구분한다. 수정 후 재검증은 횟수와 토큰 예산을 두고 종료한다. 코드 수정과 외부 게시를 하려면 작업 대상과 권한을 별도로 지정한다.

**업무 예시**  생산 실적을 보고할 때 계산 담당은 원자료와 집계 근거를 남긴다. 검토자는 같은 자료의 누락 일자와 단위를 확인하고 합계를 독립적으로 대조한다. 비교 기간의 원자료가 없으면 증감률을 미확인으로 남긴다. 보고서에는 검증한 값과 확인하지 못한 조건을 함께 표시한다.

**도입 전 확인할 동작**  검토자가 작업 결과보다 먼저 시작하지 않는지, 4번째 작업이 대기하는지, 근거가 없는 성공 주장이 통과하지 않는지, 지시가 섞인 MCP 결과가 쓰기 권한을 얻지 않는지, 단순 질문에서 추가 모델 호출이 없는지 검사한다.

## 배포와 권한

pstack은 [MIT 라이선스](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/LICENSE)를 제공한다. 원본이나 상당 부분을 포함해 배포할 때 저작권 및 허가 고지를 함께 유지한다. [Claude Code용 매핑 문서](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/docs/harness/claude-code.md)처럼 Vibdle에서 가능한 동작을 구체적으로 매핑한다. Cursor의 클라우드 실행, 외부 모델 이름, 자동 PR 게시 규칙은 기본 적용 대상에서 제외한다. 폐쇄망 프로필에는 지정한 로컬 모델과 허용 목록의 도구만 연결한다.
