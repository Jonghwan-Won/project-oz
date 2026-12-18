# M5 개발 환경 스모크 테스트 스크립트

이 스크립트들은 개발(DEV) 환경에서 또봇 쓰기 API를 실제 서버와 DB로 확인하는 데 쓴다.
운영 환경에는 쓰지 않는다. 모든 명령은 맥북 SSH 터미널의 `~/workspace/project-oz`에서 실행한다.

| 파일          | 역할                                                      | DB                 | 환경 파일               |
| ------------- | --------------------------------------------------------- | ------------------ | ----------------------- |
| `setup.mjs`   | 1회용 토큰을 만들고 M5 설정으로 전환한다                  | 접속 안 함         | 에이전트 줄만 변경      |
| `restore.mjs` | 읽기 전용 설정을 복원하고 1회용 토큰을 폐기한다           | 접속 안 함         | 에이전트 줄만 복원      |
| `dbcheck.mjs` | 대상 확인, 스냅숏, 기록 검사, 제약 검사, 잠금 검사를 한다 | 앱 계정만 사용     | 읽기만 함(`--env-file`) |
| `smoke.mjs`   | API 단계별 시험과 정리를 한다                             | 앱(API)을 통해서만 | 읽지 않음               |

## 지키는 규칙

- **비밀 값의 위치.** 토큰, 승인자 ID, DB 비밀번호는 저장소 밖 상태 폴더(`~/workspace/.agentop/m5`, 700)의 600 파일에만 둔다.
  - 명령 인자, 출력, 로그, Git, 문서에는 남기지 않는다.
  - 출력은 한 번 더 걸러 토큰, nonce, 접속 문자열을 가린다.
- **설정 전환 방식.** `.env.local`은 원자적 교체(임시 파일 생성 후 rename) 한 번으로만 바뀐다.
  - 파일이 가질 수 있는 상태는 둘뿐이다.
    - 기존 읽기 전용: 기존 토큰 해시와 `posts:read`
    - M5: 새 1회용 토큰 해시, 쓰기 권한, 승인 설정
  - 따라서 기존 토큰이 쓰기 권한을 갖는 순간은 없다.
  - 전환 중에는 기존 읽기 토큰을 쓸 수 없다. 이는 의도된 동작이다.
- **환경 파일 확인.** 다음 중 하나라도 어긋나면 아무것도 바꾸지 않고 멈춘다.
  - 파일이 일반 파일이고, 권한이 600이고, Git이 무시하며 추적하지 않는다.
  - `DATABASE_URL`이 정확히 1개이고, 대상 파일의 DEV 호스트·포트·DB·앱 계정과 일치한다.
  - `AGENT_API_ENVIRONMENT=dev`이다.
  - `NODE_ENV=production`이 없다.
- **설정 백업.** 기존 에이전트 설정은 `env-before.json`(600)에 먼저 저장하고, 다시 읽어 확인한 뒤에 전환한다.
  - 백업은 덮어쓰지 않는다.
  - 중간에 실패하면 같은 명령을 다시 실행하면 된다.
- **복원 범위.** 복원은 에이전트 설정 줄만 백업대로 되돌린다.
  - 전환 뒤에 다른 줄이 바뀌었다면 그대로 둔다.
  - 에이전트 줄이 전환 뒤에 바뀌었다면 추측하지 않고 멈춘다.
- **시험 대상 글.** 시험 글은 이번 실행에서 만든 글만 바꾼다.
  - 실행 기록(`runs/<runId>.json`)에 없는 글 ID로는 요청을 보내지 않는다.
  - 제목 앞에 `[M5 <runId>]`를 붙여, 중단되더라도 나중에 다시 찾을 수 있게 한다.
- **금지 동작.** 영구 삭제, TRUNCATE, 전체 초기화, 기존 AgentOperation 기록 삭제는 하지 않는다.
  - 정리는 시험 글의 소프트 삭제와 대기 작업 취소로만 한다.

## 순서

| 단계 | 명령                                                         | 성공 기준                                       |
| ---- | ------------------------------------------------------------ | ----------------------------------------------- |
| 준비 | NAS에서 개발 DB 백업                                         | 백업 파일, `.sha256` 파일, `pg_restore -l` 확인 |
| M5.1 | `setup.mjs`                                                  | 마지막 줄 `SETUP_DONE`                          |
| M5.2 | 필요하면 개발 서버 재시작                                    | 쓰기 경로가 토큰 없이 401                       |
|      | `dbcheck identity`, `dbcheck snapshot before`                | `DBCHECK_PASS`                                  |
|      | `smoke new`, `smoke regress`                                 | `DONE regress`                                  |
| M5.3 | `dbcheck constraints`, `smoke private`                       | `DBCHECK_PASS`, `DONE private`                  |
| M5.4 | `smoke approval`                                             | `DONE approval`                                 |
|      | 15분 뒤 `smoke expiry`                                       | `DONE expiry`                                   |
| M5.5 | `smoke concurrency`, `dbcheck lock-test <runId>`             | `DONE`, `DBCHECK_PASS`                          |
| M5.6 | `smoke long`                                                 | `DONE long`                                     |
|      | `smoke restore` (WAIT이면 안내한 시간 뒤 다시)               | `DONE restore`                                  |
|      | `dbcheck run <runId>`                                        | `DBCHECK_PASS`                                  |
| M5.7 | `smoke cleanup`                                              | `DONE cleanup`                                  |
|      | `dbcheck snapshot after`, `dbcheck compare <before> <after>` | `DBCHECK_PASS`                                  |
|      | `restore.mjs`                                                | `RESTORE_DONE`, 쓰기 404, 읽기 401              |

- 표의 짧은 이름은 다음 명령을 뜻한다. 모두 프로젝트 폴더에서 실행한다.

  | 짧은 이름     | 실제 명령                                                             |
  | ------------- | --------------------------------------------------------------------- |
  | `setup.mjs`   | `node scripts/agent-operation/m5/setup.mjs`                           |
  | `restore.mjs` | `node scripts/agent-operation/m5/restore.mjs`                         |
  | `smoke X`     | `node scripts/agent-operation/m5/smoke.mjs X --run <runId>`           |
  | `dbcheck X`   | `node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs X` |
  - `smoke new`에는 `--run`을 붙이지 않는다.

- `concurrency`는 10분 창이 비어 있어야 한다. `restore`는 한 대상 이상 여유가 있어야 한다.
  - 위 순서대로 하면 `expiry`를 기다리는 동안 창이 비워진다.

`dbcheck.mjs`는 `node --env-file=.env.local scripts/agent-operation/m5/dbcheck.mjs <mode>`로 실행한다.
DB 비밀번호는 환경 파일에서 프로세스 메모리로만 읽고 출력하지 않는다. 관리자 계정은 쓰지 않는다.

### API 시험 단계 (`smoke.mjs <단계> --run <runId>`)

| 단계          | 확인 내용                                                                    |
| ------------- | ---------------------------------------------------------------------------- |
| `regress`     | 읽기 회귀: 목록 형식, 404, 400, 프록시 차단, 토큰 혼용 차단, 작업 기록 조회  |
| `private`     | 비공개 생성, 수정, 분류 이동                                                 |
|               | 같은 요청 재전송 시 기존 결과 반환과 중복 없음                               |
|               | 변경 없음, 옛 버전, 지원하지 않는 Markdown 거부                              |
| `approval`    | 공개 승인, 승인자 불일치, 취소                                               |
|               | STALE(대기 중 대상 변경)                                                     |
|               | 재발급은 현재 승인값 필수(없으면 400, 틀리면 403), 옛 승인값 무효, 30초 제한 |
|               | 승인과 재발급 동시 요청 2회                                                  |
|               | 만료용 대기 작업 1건                                                         |
| `expiry`      | 15분 뒤 만료 상태, 취소 410, 모르는 승인값 재발급 403, 글 변화 없음          |
| `concurrency` | 같은 요청 동시 2건(1건만 실행), 요청 ID 충돌                                 |
|               | 실패한 실행의 기록과 롤백                                                    |
|               | 한 그룹의 두 대상 동시 요청(1건 승인 상향)                                   |
|               | 10분 창에서 4번째 대상의 승인 상향                                           |
| `restore`     | 삭제(승인) 후 비공개로 복원                                                  |
| `long`        | 한국어 3만 자, 개발 일지 3만 자, 한영 각 1.5만 자 저장과 조회                |
|               | 한영 각 4.5만 자는 413으로 거부되고 남는 것 없음                             |
| `cleanup`     | 이번 실행의 대기 작업 취소(승인값 없이 취소)                                 |
|               | 시험 글 소프트 삭제와 잔여물 없음 확인                                       |
| `status`      | 이번 실행의 글과 작업 수, 현재 10분 창 사용량                                |

- `regress`, `private`, `approval`, `concurrency`, `restore`는 10분 창에 여유가 있어야 한다.
  - 여유가 없으면 아무것도 보내지 않는다.
  - 대신 `WAIT ... try again in about N s`를 출력하고 종료 코드 3으로 끝난다.
- 요청은 약 1초 간격으로 보낸다. 분당 호출 제한(60회)보다 적다.
- 출력 줄은 다음 다섯 종류다.
  - `PASS <단계>/<시험> | expected=… | actual=…`
  - `FAIL …`
  - `WAIT …`
  - `INFO …`
  - `RECOVERY needed|not needed`
- 글 내용, 토큰, nonce는 출력하지 않는다.

## 실패 시 원복

- **`STOP …`이 출력된 경우.** 그 시점까지 바뀐 것은 없다. 원인을 고친 뒤 같은 명령을 다시 실행한다.
- **`setup.mjs`가 중간에 끊긴 경우.**
  - 다시 실행하면 이어서 진행한다.
  - 시험을 그만두려면 `restore.mjs`를 실행한다.
- **스모크 단계가 `FAIL`이나 `RECOVERY needed`로 끝난 경우.**
  - `smoke.mjs cleanup --run <runId>`를 실행한다.
  - 정리 후 `restore.mjs`로 설정을 복원한다.
- **`restore.mjs`가 `changed_after_setup`으로 멈춘 경우.** 누군가 에이전트 설정 줄을 손댄 것이다.
  - 이 경우 자동으로 고치지 않는다. 사람이 확인해야 한다.
  - 백업은 상태 폴더의 `env-before.json`에 있다.
- **DB 결과가 이상한 경우.**
  - 먼저 `snapshot`과 `compare`로 기존 글이 바뀌었는지 확인한다.
  - 필요하면 사전 백업으로 복구 절차를 따른다. 이 절차는 저장소 밖 인수인계 문서에 있다.
