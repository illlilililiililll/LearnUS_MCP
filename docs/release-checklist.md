# 0.2.0 배포 체크리스트

`v0.1.0` 태그는 이전 릴리스를 가리킵니다. 설정 마이그레이션과 새 설치 흐름을 포함한 후보는 `0.2.0`입니다.

## 배포 후보 확인

1. `npm ci`, `npm run lint`, `npm test`, `npm run build`, `npm run test:installer`를 실행합니다. GitHub Actions의 Windows·macOS·Linux 테스트도 확인합니다.
2. `npm run scan:secrets`로 현재 작업 트리, Git 인덱스와 전체 로컬 커밋 이력을 점검합니다. 스캔 출력은 규칙과 파일 경로만 보여 줍니다. 배포 직전 스테이징한 파일도 확인합니다.
3. `npm run pack:release`로 배포 후보를 만듭니다. 이미 잠금 파일대로 설치한 작업 디렉터리에서는 `npm run pack:release -- --offline`으로 로컬 의존성을 재사용할 수 있습니다.
4. `release-candidate/pack-files.json`에서 `npm pack --dry-run` 결과와 `SHA256SUMS`를 확인합니다. 후보에는 `.env.example`, 컴파일된 애플리케이션, 두 설치 스크립트, 배포 문서와 런타임 의존성이 포함됩니다.

깨끗한 사용자 프로필에서 릴리스 없이 설치해 보려면 체크섬 파일을 번들 옆에 둔 상태로 아래 명령을 실행합니다. 설치를 끝까지 실행하면 계정 입력과 클라이언트 등록이 진행됩니다.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\release-candidate\install.ps1 -Bundle .\release-candidate\learnus-mcp-0.2.0.tgz
```

```sh
sh release-candidate/install.sh --bundle release-candidate/learnus-mcp-0.2.0.tgz
```

실계정 로그인·제출·재생 확인은 Claude MCP에서 수행합니다. 출석 반영 여부는 LearnUs 출석 리포트에서 확인합니다.

## 사용자 승인 후 배포

1. `git ls-remote --tags origin refs/tags/v0.2.0`으로 원격 태그를 확인합니다. 사용할 수 있으면 검증을 마친 커밋을 기준으로 `git tag -a v0.2.0 -m "LearnUs MCP 0.2.0"`과 `git push origin v0.2.0`을 실행합니다.
2. 태그가 만든 **Build release artifacts** 워크플로에서 `learnus-mcp-release`를 내려받습니다. 이 워크플로는 GitHub Release 생성이나 npm 배포 권한을 사용하지 않습니다.
3. GitHub Release를 승인받았다면 확인한 산출물로 다음 명령을 실행합니다.

   ```sh
   gh release create v0.2.0 release-candidate/learnus-mcp-0.2.0.tgz release-candidate/install.ps1 release-candidate/install.sh release-candidate/SHA256SUMS --verify-tag --title "LearnUs MCP 0.2.0"
   ```

4. npm 배포도 승인받았다면 패키지 이름의 사용 가능 여부를 확인하고 `npm publish release-candidate/learnus-mcp-0.2.0.tgz`를 실행합니다.
