# LearnUs MCP

MCP 클라이언트에서 연세대학교 LearnUs의 과제, 일정, 공지, 영상 학습 상태와 강의자료를 조회하는 로컬 서버입니다. 요청한 과제를 제출하거나 LearnUs 영상을 백그라운드에서 재생할 수 있습니다.

TypeScript · 로컬 stdio MCP · LearnUs

## 빠른 시작

로컬 stdio MCP를 지원하는 클라이언트가 필요합니다. 지원 환경은 Windows·macOS·Linux의 x64·arm64이며, 설치 스크립트를 사용하면 Node.js는 **22.19.0 이상**이 없을 때만 사용자 폴더에 설치됩니다.

### 한 줄 설치

아래 명령은 GitHub에 `v0.2.0` 릴리스 파일이 올라간 뒤 사용할 수 있습니다. 다운로드한 스크립트를 먼저 확인하려면 명령의 실행 부분을 생략하세요.

**Windows PowerShell**

```powershell
$installer = Join-Path $env:TEMP 'learnus-install.ps1'; curl.exe -fL https://github.com/illlilililiililll/LearnUS_MCP/releases/download/v0.2.0/install.ps1 -o $installer; if ($LASTEXITCODE -eq 0) { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer }
```

**macOS·Linux**

```sh
installer="$(mktemp)" && curl -fL https://github.com/illlilililiililll/LearnUS_MCP/releases/download/v0.2.0/install.sh -o "$installer" && sh "$installer"
```

설치 스크립트는 지원 LTS 계열의 공식 Node 압축 파일을 `SHASUMS256.txt`로 검증합니다. LearnUs MCP 번들은 `SHA256SUMS`로 검증합니다. Chrome → Edge → Chromium 순으로 탐지하며, 브라우저가 없으면 Playwright Chromium과 필요한 구성 요소를 받습니다. 파일별 다운로드 출처와 용량을 표시하며, 용량을 확인할 수 없는 경우에는 미확인으로 표시합니다. `-Yes` 또는 `--yes`를 지정해 다운로드 확인을 건너뛸 수 있습니다. 계정은 계속 터미널에서 입력합니다. 프록시를 사용 중이면 `HTTPS_PROXY`를 상속합니다.

런처는 Windows의 `%LOCALAPPDATA%\LearnUS-MCP\bin\learnus-mcp.cmd`, macOS·Linux의 `~/.learnus-mcp/bin/learnus-mcp`에 생깁니다. 전역 PATH를 수정하지 않으므로 터미널에서는 이 전체 경로를 사용하세요. 릴리스 전에는 [배포 체크리스트](docs/release-checklist.md)의 로컬 번들 경로로 확인할 수 있습니다.

### 수동 설치

Node.js 22.19.0 이상과 npm이 필요합니다.

```bash
git clone https://github.com/illlilililiililll/LearnUS_MCP.git
cd LearnUS_MCP
npm i
npx learnus-mcp setup
npx learnus-mcp install --all
```

`npm i`가 소스를 빌드하고 저장소 안에서 CLI를 사용할 수 있게 합니다. `setup`은 터미널에서 포털 아이디와 비밀번호를 입력받아 OS 설정 폴더의 `.env`에 저장합니다. 비밀번호 입력은 표시되지 않습니다. 필요한 경우 Chromium을 먼저 설치하고 로그인 성공 여부를 표시합니다. Linux에서 시스템 라이브러리도 필요하면 `npx playwright install --with-deps chromium`을 사용하세요.

`install --all`은 감지된 Claude Desktop, Claude Code, Codex를 등록합니다. 서버를 선택하려면 `--client claude`, `--client claude-code` 또는 `--client codex`를 사용하세요. 등록에는 실행 명령과 서버 경로만 사용하며, 기존 설정을 변경하기 전에 `.bak`을 만듭니다. `--dry-run`은 파일 변경이나 클라이언트 명령 실행 없이 계획을 표시합니다.

| 클라이언트 | 등록 결과 |
| --- | --- |
| Claude Desktop | `claude_desktop_config.json`의 `mcpServers.learnus` |
| Claude Code | 사용자 범위에 `claude mcp add`로 등록 |
| Codex | `~/.codex/config.toml`의 `[mcp_servers.learnus]` |

각 항목에는 실제 Node 실행 파일과 MCP 서버의 절대 경로가 들어갑니다. 등록 후 클라이언트를 재시작하거나 도구 목록을 다시 불러오세요. 자세한 위치는 [MCP Host 설정](docs/codex-mcp-host-setup.md)을 참고하세요.

### 진단과 제거

- `learnus-mcp doctor`는 Node 버전·출처, 브라우저 경로·출처, `.env` 경로·권한, 필수값, 로그인 결과와 클라이언트 등록 상태를 점검합니다. 소스 설치에서는 `npx learnus-mcp doctor`를 사용하세요.
- `learnus-mcp uninstall --client codex`는 Codex 등록을 제거합니다. `learnus-mcp uninstall --purge`는 등록과 `.env`, 설치 기록에 있는 런처·코드·Node·Chromium 구성 요소를 제거합니다. 제거 전 경로를 보려면 `--dry-run`을 붙이세요. Windows에서는 프로세스가 종료된 뒤 설치 파일을 삭제합니다.

### 대화창에서 설정과 조회

대화창에서 **“LearnUS 설정해줘”**라고 하면 `learnus_get_setup_status`로 현재 값과 출처를 확인한 뒤 `learnus_configure`를 호출할 수 있습니다. 계정이 없으면 도구가 로컬 터미널을 열어 `setup`을 시작합니다. `terminalLaunched: false`라면 응답의 명령을 직접 실행하세요. 계정 입력이 끝나면 에이전트가 설정 상태를 다시 확인하고 처음 요청을 이어갈 수 있습니다.

“기본 영상 모드를 헤드리스로 바꿔줘”처럼 요청하면 `learnus_configure`가 비민감 항목만 변경합니다. 자격증명 변경은 터미널의 `setup`을 다시 실행하세요. 대화창에서 계정 삭제를 요청하면 `learnus_reset_credentials`가 사용자 확인 후 `.env`의 아이디·비밀번호 줄만 비웁니다.

설정이 끝나면 다음처럼 요청하세요.

- “LearnUs에서 수강 중인 강좌를 보여줘.”
- “이번 주 LearnUs 과제와 영상 학습 현황을 정리해 줘.”
- “이 강좌의 최근 공지와 강의자료 목록을 보여줘.”

조회 도구가 필요할 때 자동으로 로그인합니다. `learnus_auth_status`를 먼저 호출할 필요는 없습니다. 실제 도구 선택은 클라이언트와 모델에 따라 달라집니다.

## 제공 도구

주간 과제·출석·학습 질문에는 `learnus_get_weekly_tasks`, 여러 범주의 종합 조회에는 `learnus_get_overview`, 특정 항목에는 개별 도구를 사용합니다. 학업과 무관한 개인 할 일 질문에는 LearnUs를 자동 우선하지 않습니다.

| 분류 | 도구 | 용도 |
| --- | --- | --- |
| 설정 | `learnus_get_setup_status` | 설정 여부, 유효한 값, 출처와 저장 위치 확인 |
| 설정 | `learnus_configure` | 비민감 기본값을 `.env`에서 변경 |
| 설정 | `learnus_reset_credentials` | 확인 후 `.env`의 계정 두 줄을 비움 |
| 종합 | `learnus_get_weekly_tasks` | 영상 학습을 포함한 주간 학업 요약 |
| 종합 | `learnus_get_overview` | 과제·일정·공지 등 선택한 범주의 요약 |
| 강좌 | `learnus_list_courses` | 수강 강좌 목록 |
| 강좌 | `learnus_get_course` | 특정 강좌의 구조와 활동 |
| 강좌 | `learnus_list_activities` | 강좌별 학습 활동 목록 |
| 과제·일정 | `learnus_get_assignment` | 과제 안내, 마감, 첨부파일과 제출·채점 상태 |
| 과제·일정 | `learnus_prepare_assignment_submission` | 요청한 과제와 로컬 파일·텍스트를 확인하고 파일 요약 제공 |
| 과제·일정 | `learnus_submit_assignment` | 준비한 과제 제출 및 제출 상태 확인 |
| 과제·일정 | `learnus_cancel_assignment_submission` | LearnUs가 취소를 허용한 본인 제출 제거 |
| 과제·일정 | `learnus_replace_assignment_file` | 편집 가능한 제출의 지정 첨부파일 한 개 교체 |
| 과제·일정 | `learnus_upcoming` | 지정 기간의 일정과 마감 |
| 공지·알림 | `learnus_list_announcements` | 공지 목록 |
| 공지·알림 | `learnus_get_announcement` | 공지 본문과 첨부파일 |
| 공지·알림 | `learnus_list_notifications` | 알림 목록 |
| 영상 | `learnus_list_videos` | 강좌별 영상 목록 |
| 영상 | `learnus_get_video_attendance` | 영상별 학습·출석 상태 |
| 영상 | `learnus_watch_video` | 실제 플레이어를 재생하거나 중지 |
| 영상 | `learnus_get_learning_overview` | 필수 미완료·완료·선택/제외·불명 상태 요약 |
| 자료 | `learnus_list_files` | 강의자료 목록 |
| 자료 | `learnus_download_file` | 요청한 파일을 로컬에 다운로드 |
| 진단 | `learnus_auth_status` | 현재 프로세스의 로그인 상태 확인 |

직접 도구를 호출할 때는 조회 결과의 ID를 사용하세요. `courseId`·`moduleId`·`articleId`·`videoId`는 양의 정수 문자열, 과제 상세의 `cmid`는 양의 정수 숫자, `fileId`는 등록된 UUID입니다. 입력 필드와 선택 옵션은 클라이언트에 노출되는 도구 스키마에서 확인할 수 있습니다.

### 과제 제출과 영상 재생

- “LearnUs 과제 123456에 이 파일을 제출해 줘”라고 요청하면, 클라이언트가 같은 PC에 있는 파일의 절대경로를 사용합니다. 읽을 수 있는 UTF-8 텍스트 파일은 파일당 최대 3줄의 요약용 발췌를 표시한 다음 제출합니다. 파일과 온라인 텍스트를 함께 보낼 수도 있습니다.
- 명시적인 제출 요청은 추가 승인 없이 진행합니다. 준비 ID는 10분간 유효하며 `expiresAt`으로 만료 시각을 알려줍니다. LearnUs가 제출 서약을 요구하면 확인한 뒤 임시 저장본에서 이어갈 수 있습니다. 제출 결과의 `draftStatus`는 저장본이 남아 있는지 알려줍니다.
- 영상은 처음에는 플레이어 창으로 재생합니다. `mode: "headless"` 또는 설정에서 백그라운드 재생을 선택할 수 있으며, 2배속은 플레이어가 제공할 때 선택합니다. 같은 강좌·영상 ID로 `action: "stop"`을 보내 재생을 중지할 수 있습니다.

### 영상 요청과 시청 상태

- VOD 진입점은 `GET /mod/vod/view.php?id=<cmid>`입니다. 실제 스트림 요청은 페이지의 플레이어가 실행합니다. `playback.mediaSources`에는 관찰된 스트림·매니페스트 응답의 오리진과 종류가 표시됩니다.
- `playback.positionSeconds`와 `playback.durationSeconds`는 실제 플레이어에서 읽습니다. 영상이 끝나면 재생 페이지가 닫히고 기존 리포트 캐시가 갱신 대상으로 표시됩니다.
- LearnUs의 시청 진도와 출석 결과는 `GET /report/ubcompletion/progress.php?id=<courseId>`와 여기서 연결되는 상세 리포트에서 읽습니다. 리포트에 영상별 출석 인정 요구 시간이 있으면 `attendanceRequiredSeconds`로 제공합니다. `attendanceStatus: "attended"`는 LearnUs 리포트가 출석을 인정한 경우에 반환합니다. [연세대 영상 출석 안내](https://oia.yonsei.ac.kr/news.php?act=view&cmid=m05_03&mid=m05_03&pact=&page=5&sHeader=&skeyword=&uid=10787)

### 조회 결과를 읽는 기준

- 주간 조회는 기본적으로 **한국 시간(Asia/Seoul) 오늘부터 14일 뒤까지** 조회합니다. 이번 주 월요일 이후에 마감된 미제출 과제도 포함합니다. `from`과 `to`로 범위를 지정할 수 있습니다.
- 학기는 LearnUs 명시값, 강좌 기간, 섹션·VOD 개방 기간, 과제·퀴즈 마감일, 출석·게시판 날짜, 강좌명 학기 표기 순으로 판정합니다. 각 날짜 근거에서 과반이 속한 학기를 사용합니다. 학기 시작 전 2주 안의 개방일은 같은 학기를 가리키는 근거가 있을 때 해당 학기로 계산합니다. 다운로드 경로도 같은 학기를 사용하며 여름은 `year-summer`, 겨울은 `year-winter`, 학기 정보가 없으면 `기타`에 저장합니다.
- `overview`는 기본적으로 일정·과제·공지를 각각 최대 10개 요약합니다. 강좌·알림·학습 상태는 선택 옵션이며, `weekly_tasks`는 학습 상태도 포함합니다.
- 공지·알림·새 파일은 정보성 항목입니다. 반드시 해야 할 일로 취급하지 않으며, 대상이나 마감 근거가 부족하면 `unknown`을 유지합니다.
- 영상의 완료·진도·출석은 구분합니다. Moodle 완료 표시는 다운로드나 실제 독서를 증명하지 않습니다. 일부 조회가 실패하면 경고로 알립니다.

자세한 기준은 [주간 조회](docs/weekly-tasks.md)와 [학습 상태 해석](docs/m86-semantics.md)을 참고하세요.

## 설정

`.env`에는 로그인 정보가 평문으로 저장됩니다. 클라이언트 대화나 공유 폴더에 넣지 말고, 배포·문제 보고 시에는 마스킹된 `doctor` 출력을 사용하세요. 여섯 설정 섹션은 [.env.example](.env.example)에 있습니다.

| OS | `.env` 기본 위치 |
| --- | --- |
| Windows | `%APPDATA%\LearnUS-MCP\.env` |
| macOS | `~/Library/Application Support/LearnUS-MCP/.env` |
| Linux | `$XDG_CONFIG_HOME/learnus-mcp/.env` 또는 `~/.config/learnus-mcp/.env` |

우선순위는 **프로세스 환경변수 → `.env` → 기본값**입니다. 환경변수의 아이디와 비밀번호는 두 값이 모두 있을 때 한 쌍으로 사용합니다. `LEARNUS_ENV_FILE`로 파일 위치를 바꾸려면 MCP 서버를 실행하는 환경과 터미널에 같은 값을 전달하세요. 저장소의 `.env`는 이 변수로 명시했을 때만 읽힙니다.

최초 실행 시 기존 프로필의 `config.json` 설정을 `.env`로 병합한 뒤 원본을 제거합니다. 기존 `.env` 값이 우선합니다. 설정 변경은 주석과 항목 순서를 보존합니다. macOS·Linux에서는 파일 권한 `600`, Windows에서는 현재 사용자 전용 ACL을 적용합니다. 설정 상태는 외부에서 만든 파일의 권한이 넓을 때 `ENV_FILE_PERMISSIONS_OPEN`을 반환합니다.

이전 버전에서 Windows 자격증명 관리자에 계정을 등록했다면 터미널의 `setup`으로 새 `.env`에 계정을 등록하세요.

| 설정 섹션 | 환경변수 | 기본값 / 용도 |
| --- | --- | --- |
| 1. 계정 (필수) | `LEARNUS_ID` / `LEARNUS_PASSWORD` | 연세 포털 아이디와 비밀번호. 터미널에서 입력 |
| 2. 로그인·세션 | `LEARNUS_AUTO_RELOGIN` | `true` |
| 2. 로그인·세션 | `LEARNUS_LANGUAGE` | `ko` 고정 |
| 3. 다운로드 | `LEARNUS_DOWNLOAD_ROOT` | OS 문서 폴더 아래 `LearnUS` |
| 3. 다운로드 | `LEARNUS_FOLDER_STRUCTURE` | `semester/course`, 과목 폴더만 쓰려면 `course` |
| 4. 과제·일정 조회 | `LEARNUS_LOOKUP_DAYS` | 주간 조회 14일, 허용 범위 1–90일 |
| 5. 영상 재생 | `LEARNUS_PLAYBACK_MODE` | `visible`, Linux에서 디스플레이가 없으면 `headless` |
| 5. 영상 재생 | `LEARNUS_PLAYBACK_SPEED` | `1`, 플레이어가 지원하면 `2` 가능 |
| 6. 성능·고급 (선택) | `LEARNUS_CACHE_TTL_SECONDS` | 비우면 기능별 기본값, `0`이면 비활성화 |
| 6. 성능·고급 (선택) | `LEARNUS_BROWSER_PATH` | 비우면 Playwright Chromium 경로 사용 |

| 환경변수 | 기본값 / 용도 |
| --- | --- |
| `LEARNUS_MAX_DOWNLOAD_BYTES` | 파일 크기 제한 50 MiB |
| `LEARNUS_MAX_CONCURRENT_REQUESTS` | 동시 요청 기본 4개, 허용 범위 1–32개 |
| `LEARNUS_CACHE_ENABLED` | `0`이면 TTL 설정에 관계없이 캐시 비활성화 |
| `LEARNUS_COURSE_CONTEXT_OVERRIDES` | 강좌 ID별 `audienceTags` JSON |
| `LEARNUS_INTEGRATION` | 실계정 조회 테스트 활성화 여부, 기본 `0` |
| `LEARNUS_DOWNLOAD_INTEGRATION` | 다운로드 통합 테스트 활성화 여부, 기본 `0` |

기능별 캐시는 별도로 유지됩니다. 상세 동작은 [캐시·요청 제어](docs/performance.md)를 참고하세요.

## 보안과 제한

Playwright로 실제 SSO 페이지에서 인증하고, 인증된 요청으로 LearnUs 데이터를 조회합니다. 세션과 쿠키는 메모리에 보관하며 CAPTCHA·다중 인증을 우회하지 않습니다.

- 세션이 만료되면 설정된 자격증명으로 재로그인하고 중단된 요청을 한 번 재시도합니다. 세션을 복구할 수 없으면 `AUTH_REQUIRED`를 반환합니다.
- `learnus_auth_status`는 활성 세션을 확인하고 만료 시 복구를 시도합니다. `lastLoginAt`은 이 프로세스의 마지막 로그인 성공 시각입니다.
- 제출 취소는 LearnUs가 본인에게 제공하는 제거 기능을 사용하므로 제출 본문과 첨부파일이 함께 삭제될 수 있습니다. 파일 교체는 `get_assignment`의 `submissionFiles`에서 기존 이름을 확인한 뒤 교체 파일의 절대 경로로 실행합니다.
- 헤드리스 모드는 음소거로 재생을 시작합니다. 시작에 실패하면 사유를 남기고 창 모드로 전환합니다. 수업의 출석 인정 기간과 재생 조건을 확인하고, 무인 재생 후에는 LearnUs 출석 리포트에서 반영 여부를 확인하세요. 퀴즈와 알림 도구는 조회용입니다.
- 다운로드는 사용자가 요청한 등록 파일만 처리합니다. 지정 폴더에 저장하고 기존 파일을 덮어쓰지 않습니다.
- `ubfile`과 과제 첨부파일을 지원합니다. 일부 `resource`·`folder` 자료는 `FILE_SOURCE_RESEARCH_REQUIRED`를 반환할 수 있습니다.
- 사이트 HTML 변경 시 파서 수정이 필요할 수 있습니다. 시간표의 실제 조회 기능과 원격 MCP 연결은 제공하지 않습니다.

문제가 생기면 [보안 및 제한 사항](docs/security.md)을 확인하세요. [이슈](https://github.com/illlilililiililll/LearnUS_MCP/issues)를 남길 때는 인증정보·쿠키·개인 학습자료를 제외하세요.

## 개발 및 검증

```bash
npm run build
npm run lint
npm test
npm run test:browser
npm run test:inspector
```

Inspector UI는 `npm run inspector`로 실행합니다. 실계정 검증은 인증정보와 `LEARNUS_INTEGRATION=1`을 안전하게 전달한 환경에서 `npm run test:integration:release`로 실행하세요. 다운로드 검증에는 별도 활성화가 필요하며, 일반 CI에는 실계정 인증정보를 설정하지 않습니다.

구조와 검증의 세부 사항은 아래 문서에 정리되어 있습니다.

- [아키텍처](docs/architecture.md)
- [응답 크기·토큰 평가](docs/m9-token-evaluation.md) — `npm run evaluate:tokens`; 실제 LLM 토큰 수나 클라이언트의 도구 선택을 검증하는 측정은 아닙니다.
- [릴리스 체크리스트](docs/release-checklist.md)

## 라이선스

[MIT](LICENSE)
