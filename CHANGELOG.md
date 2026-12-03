# Changelog

## 0.2.0

### Breaking changes

- 설정 저장소가 `config.json`에서 OS별 설정 디렉터리의 `.env`로 바뀌었습니다. 최초 실행 시 이전 JSON의 설정을 기존 `.env` 값과 병합하고, 저장에 성공하면 이전 파일을 삭제합니다. 같은 항목은 기존 `.env` 값이 우선하며 프로세스 환경변수는 계속 최우선입니다.
- Windows 자격 증명 관리자 연동을 제거했습니다. 거기에 저장됐던 연세 포털 계정은 터미널에서 `learnus-mcp setup`을 실행해 다시 입력하세요. 소스에서 실행 중이라면 `npx learnus-mcp setup`을 사용하세요. 입력한 계정은 OS별 `.env`에 저장됩니다. 기본 경로와 파일 권한은 [README의 설정 안내](README.md#설정)를 참고하세요.

### 추가 및 개선

- Windows, macOS, Linux용 사용자 단위 설치 스크립트와 Claude Desktop, Claude Code, Codex 등록 CLI를 추가했습니다.
- `learnus_get_setup_status`, `learnus_configure`, `learnus_reset_credentials`를 추가했습니다. 첫 설정의 터미널 안내, 설치 진단과 설치 기록 기반 제거를 지원합니다.
- 실사용 피드백을 바탕으로 강좌·과제·출석 조회, 학기 판정, 자료 다운로드를 개선했습니다.
- 과제 제출·파일 교체·제출 취소, 영상 재생과 세션 만료 시 재로그인을 추가했습니다.

## 0.1.0

- LearnUs 강좌·과제·공지·일정·출석·자료 조회를 위한 첫 stdio MCP 버전입니다.
