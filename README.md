# LearnUS MCP

연세대학교 LearnUs를 MCP 클라이언트(Claude, Codex 등)에 연결하는 로컬 MCP 서버입니다.
과제·일정·공지·영상 출석을 조회하고, 강의자료 다운로드와 과제 제출, 영상 재생을 대화로 처리할 수 있습니다.

TypeScript · 로컬 stdio MCP · Windows / macOS / Linux

## 주요 기능

- **학업 현황**: 주간 할 일, 과제 마감·제출 상태, 일정, 공지·알림
- **영상 학습**: 영상별 시청 진도와 출석 인정 여부, 영상 재생(창·백그라운드, 2배속)
- **강의자료**: 자료 목록 조회와 학기·과목별 폴더 다운로드
- **과제 제출**: 파일·텍스트 제출, 첨부파일 교체, 제출 취소
- **세션 관리**: 로그인 만료 시 자동 재로그인

모든 요청은 내 컴퓨터에서 실행되며, 계정 정보는 로컬 설정 파일에만 저장됩니다.

## 요구 사항

- Windows, macOS, Linux (x64 / arm64)
- MCP 클라이언트: Claude Desktop, Claude Code, Codex 중 하나 이상
- 연세 포털 계정

Node.js(22.19 이상)와 Chrome·Edge는 설치 스크립트가 확인합니다. 없으면 사용자 폴더에 자동으로 받으므로 미리 설치하지 않아도 됩니다.

## 설치

터미널에 명령어 한 줄을 붙여 넣어 실행하면 설치부터 클라이언트 연결까지 한 번에 진행됩니다.

**Windows** — 시작 메뉴에서 PowerShell을 열고 실행:

```powershell
$installer = Join-Path $env:TEMP 'learnus-install.ps1'; curl.exe -fL https://github.com/illlilililiililll/LearnUS_MCP/releases/download/v0.2.1/install.ps1 -o $installer; if ($LASTEXITCODE -eq 0) { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer }
```

**macOS · Linux** — 터미널에서 실행:

```bash
installer="$(mktemp)" && curl -fL https://github.com/illlilililiililll/LearnUS_MCP/releases/download/v0.2.1/install.sh -o "$installer" && sh "$installer"
```

설치 스크립트는 다음 순서로 진행됩니다.

1. **환경 확인** — Node.js와 브라우저가 없으면 받을 파일과 용량을 보여 주고 동의를 받습니다. (`-Yes` / `--yes`로 생략 가능)
2. **계정 입력** — 연세 포털 아이디와 비밀번호를 입력합니다. 비밀번호는 화면에 표시되지 않습니다.
3. **로그인 테스트** — 입력한 계정으로 LearnUs 로그인을 확인합니다.
4. **클라이언트 등록** — 설치된 Claude Desktop, Claude Code, Codex를 찾아 MCP 서버로 등록합니다. 기존 설정 파일은 `.bak`으로 백업합니다.

설치가 끝나면 **클라이언트 앱을 완전히 종료한 뒤 다시 실행**하세요.

> 받은 파일은 공식 체크섬(`SHA256SUMS`, Node.js `SHASUMS256.txt`)으로 검증합니다. 시스템 전역 설치나 관리자 권한은 필요하지 않습니다.

### CLI 위치

설치 후 `learnus-mcp` 명령은 아래 경로에 생깁니다. PATH에 추가하지 않으므로 전체 경로로 실행하세요.

| OS | 경로 |
|---|---|
| Windows | `%LOCALAPPDATA%\LearnUS-MCP\bin\learnus-mcp.cmd` |
| macOS · Linux | `~/.learnus-mcp/bin/learnus-mcp` |

## 사용법

클라이언트에서 자연어로 요청하면 됩니다.

```
이번 주 LearnUs 과제와 영상 남은 거 정리해 줘
객체지향프로그래밍 최근 공지와 강의자료 보여줘
연세정신과인권 15주차 영상 출석 인정됐어?
C:\Users\me\Desktop\report.docx 를 글쓰기 기말과제에 제출해 줘
```

- 과제 제출 시에는 파일의 **절대 경로**를 알려 주세요. 제출 전 파일 요약을 확인한 뒤 실제로 제출됩니다.
- 다운로드한 자료는 기본적으로 `문서/LearnUS/<학기>/<과목>/`에 저장됩니다.
- 계정이 설정되지 않은 상태에서 요청하면 setup 터미널이 열립니다.

<details>
<summary>제공 도구 목록</summary>

| 분류 | 도구 |
|---|---|
| 설정 | `learnus_get_setup_status`, `learnus_configure`, `learnus_reset_credentials` |
| 종합 | `learnus_get_weekly_tasks`, `learnus_get_overview` |
| 강좌 | `learnus_list_courses`, `learnus_get_course`, `learnus_list_activities` |
| 과제·일정 | `learnus_get_assignment`, `learnus_prepare_assignment_submission`, `learnus_submit_assignment`, `learnus_cancel_assignment_submission`, `learnus_replace_assignment_file`, `learnus_upcoming` |
| 공지·알림 | `learnus_list_announcements`, `learnus_get_announcement`, `learnus_list_notifications` |
| 영상 | `learnus_list_videos`, `learnus_get_video_attendance`, `learnus_watch_video`, `learnus_get_learning_overview` |
| 자료 | `learnus_list_files`, `learnus_download_file` |
| 진단 | `learnus_auth_status` |

`learnus_get_weekly_tasks`는 완료된 과제·자료·영상을 기본으로 포함합니다. 완료 항목을 숨기려면 `includeCompleted: false`를 지정하세요. 조회 결과의 해석 기준은 [주간 조회와 학습 상태 해석](docs/weekly-tasks.md)을 참고하세요.
</details>

## 설정

기본값으로 바로 사용할 수 있습니다. 바꾸고 싶다면 클라이언트에 요청하세요.

```
다운로드 폴더를 D:\LearnUS로 바꿔줘
과제 조회 기간을 21일로 늘려줘
영상 기본 재생 모드를 백그라운드로 바꿔줘
```

계정을 바꿀 때는 터미널에서 `learnus-mcp setup`을 다시 실행합니다.

설정은 OS별 `.env` 파일에 저장되며, 우선순위는 **프로세스 환경변수 → `.env` → 기본값**입니다.

| OS | 위치 |
|---|---|
| Windows | `%APPDATA%\LearnUS-MCP\.env` |
| macOS | `~/Library/Application Support/LearnUS-MCP/.env` |
| Linux | `$XDG_CONFIG_HOME/learnus-mcp/.env` (기본 `~/.config/learnus-mcp/.env`) |

| 변수 | 기본값 | 설명 |
|---|---|---|
| `LEARNUS_ID`, `LEARNUS_PASSWORD` | — | 연세 포털 계정 (필수) |
| `LEARNUS_AUTO_RELOGIN` | `true` | 세션 만료 시 자동 재로그인 |
| `LEARNUS_LOGIN_MODE` | `auto` | `auto`와 `http`는 HTTP 우선. 확정된 계정 오류·추가 인증 요구를 제외한 실패는 Chromium으로 한 번 재시도. 두 번 연속 전환되면 해당 프로세스에서 Chromium 유지. `browser`는 처음부터 Chromium 사용 |
| `LEARNUS_CACHE_ENABLED` | 활성 | `0`이면 디스크 캐시와 일반 메모리 TTL 캐시 비활성화 |
| `LEARNUS_DOWNLOAD_ROOT` | `문서/LearnUS` | 다운로드 폴더 |
| `LEARNUS_FOLDER_STRUCTURE` | `semester/course` | 폴더 구조 (`semester/course` 또는 `course`) |
| `LEARNUS_LOOKUP_DAYS` | `14` | 주간 조회 기간 (1–90일) |
| `LEARNUS_PLAYBACK_MODE` | `visible` | 영상 재생 모드 (`visible` / `headless`) |
| `LEARNUS_PLAYBACK_SPEED` | `1` | 기본 배속 (`1` / `2`) |

전체 항목은 [.env.example](.env.example)을 참고하세요.

`learnus-mcp bench-login --runs 3`은 두 로그인 방식별 로그인·재로그인, 첫 강좌 조회, 캐시가 채워진 강좌·주간 조회의 시간과 실패한 회차를 표시합니다. 로그인 진단 도구는 최근 로그인 방식과 시간, HTTP 실패 단계 및 Chromium 모드 고정 여부를 반환합니다. [성능 측정 안내](docs/performance.md)

## 문제 해결

먼저 `learnus-mcp doctor`로 설치·설정·로그인·클라이언트 등록 상태를 점검하세요. 출력의 계정 정보는 가려져 있습니다.

| 증상 | 해결 |
|---|---|
| 클라이언트에 LearnUs 도구가 보이지 않음 | 앱을 완전히 종료 후 재실행. 계속되면 `learnus-mcp install --all` |
| `SETUP_REQUIRED` | 계정 미설정. `learnus-mcp setup` 실행 |
| `AUTH_REQUIRED` | 비밀번호 변경 또는 추가 인증 필요. `learnus-mcp setup`으로 재입력 |
| 설치 중 다운로드 실패 | 네트워크 확인 후 재실행. 프록시 환경은 `HTTPS_PROXY` 설정 |

해결되지 않으면 [Issues](https://github.com/illlilililiililll/LearnUS_MCP/issues)에 `doctor` 출력과 함께 남겨 주세요. 비밀번호·쿠키·개인 학습자료는 첨부하지 마세요.

## 제거

```bash
learnus-mcp uninstall --purge            # 등록, .env, 설치한 구성 요소 모두 제거
learnus-mcp uninstall --client codex     # 특정 클라이언트 등록만 제거
```

`--dry-run`을 붙이면 삭제할 항목만 미리 보여 줍니다. 설치 이전부터 있던 Node.js와 브라우저는 제거하지 않습니다.

## 보안 및 주의 사항

- `.env`에는 계정이 평문으로 저장됩니다. macOS·Linux는 권한 `600`, Windows는 현재 사용자 전용 ACL을 적용합니다. 공유 폴더나 저장소에 두지 마세요.
- 과제 제출·취소·파일 교체는 실제 LearnUs 데이터를 변경합니다.
- 백그라운드(`headless`) 재생은 출석으로 인정되지 않을 수 있습니다. 재생 후 LearnUs 출석 현황을 확인하세요. ([연세대 영상 출석 안내](https://oia.yonsei.ac.kr/news.php?act=view&cmid=m05_03&mid=m05_03&pact=&page=5&sHeader=&skeyword=&uid=10787))
- CAPTCHA·다중 인증은 우회하지 않으며, 퀴즈 응시 기능은 없습니다.
- 학교 공식 서비스가 아니며, LearnUs 화면 구조가 바뀌면 일부 기능이 동작하지 않을 수 있습니다.

자세한 내용은 [보안과 제한 사항](docs/security.md)을 참고하세요.

## 개발

Node.js 22.19 이상과 npm이 필요합니다.

```bash
git clone https://github.com/illlilililiililll/LearnUS_MCP.git
cd LearnUS_MCP
npm i
npx learnus-mcp setup
npx learnus-mcp install --all      # --client claude | claude-code | codex, --dry-run
```

```bash
npm run build && npm run lint && npm test
npm run test:browser
npm run test:inspector
```

실계정 통합 테스트는 `LEARNUS_INTEGRATION=1`로 활성화합니다. 일반 CI에는 계정을 설정하지 않습니다.

관련 문서: [아키텍처](docs/architecture.md) · [학습 상태 의미](docs/m86-semantics.md) · [캐시·요청 제어](docs/performance.md) · [토큰 평가](docs/m9-token-evaluation.md) · [MCP 호스트 설정](docs/codex-mcp-host-setup.md) · [릴리스 체크리스트](docs/release-checklist.md)

## 라이선스

[MIT](LICENSE)
