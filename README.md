# 🏢 captain-hq-engine — CAPTAIN HQ 독립 관제 (0원 · 무백엔드)

> **2026-12-29 구축** · public GitHub Pages + GitHub Actions(무료) + `localStorage`(`hq2.*`) · 비밀값 0 · 유료 API 0
> 라이브: **https://wewinjps.github.io/captain-hq-engine/**

기존 본사 홈 화면(`captain-command/hq.html`)의 **조회·폴링 레이어만** 분리한 읽기 전용 관제다.
15분마다 GitHub Actions 가 **공개 조회 URL 5종**만 읽어 `data/` 에 요약 스냅샷을 남기고,
정적 페이지는 **자기 GitHub Pages 의 `data/*.json` 만** 읽는다 → 브라우저발 조회 API 호출 **0회**.

- 쓰기·승인·반려·매출 기록·스캔은 이 저장소에 없다. 관리 작업은 기존 관제 화면에서:
  **https://wewinjps.github.io/captain-command/hq.html**
- 기존 화면·백엔드·DB·다른 저장소는 **수정 0건**. 이 저장소는 읽기만 한다.
- 되돌리기: Actions 워크플로 `disable` → 페이지는 직전 스냅샷을 STALE 로 표시. 런처 링크 교체 전이라 기존 화면과 병존한다.

---

## 1. 구조

```
captain-hq-engine/
├─ .github/workflows/hq-snapshot.yml   # cron "*/15 * * * *" + workflow_dispatch · contents: write · concurrency
├─ scripts/hq_snapshot.py              # 표준 라이브러리(urllib)만 · --dry-run · 365일 YYYY-MM 롤업 · 300KB 캡 거부 · Actions 에서 변경 시 [skip ci] 자동 커밋·푸시
├─ data/
│   ├─ hq_snapshot.json                # 최신 스냅샷 (덮어쓰기 · ≤ 60KB)
│   └─ hq_history.json                 # 일별 1레코드 append (같은 날짜 갱신 · ≤ 240KB · 365일 초과 시 월별 롤업)
├─ index.html · home.css · home.js     # 정적 관제 (PC 와이드 + 모바일 반응형 · 외부 스크립트·폰트 0)
├─ .nojekyll                           # GitHub Pages 그대로 정적 서빙
├─ robots.txt                          # 색인 제외 (Disallow: /)
└─ README.md
```

### 읽기 대상 (공개 URL 5종 · 인증 0)

| # | 대상 | 회수/회(15분) | 저장 형태 |
|---|---|---|---|
| 1 | `${HQ_SNAP_API_BASE}/api/aurora/centers/public` | 1 | 요약 트림(≤ 40KB) — 10센터 KPI·승인 대기·상위 기회 |
| 2 | `${HQ_SNAP_API_BASE}/api/revenue-os/summary` | 1 | KPI·채널 3·상위 5 트림 |
| 3 | `https://captain-free-hub.pages.dev/healthz` + `https://captain-echo-2..10.pages.dev/healthz` | 10 | **Cloudflare 직접 조회** (중간 서버 경유 0) |
| 4 | `https://wewinjps.github.io/nighthawk-command/data/fleet-live-board.json` | 1 | 함대 요약·에코 10 트림 |
| 5 | `https://wewinjps.github.io/nighthawk-command/data/coupang-v2-board.json` | 1 | KPI·상품 10 트림 |

- **`HQ_SNAP_API_BASE`** 는 저장소 코드에 하드코딩하지 않는다. GitHub Actions **Repository Variable**(비밀값 아님, 공개 주소)로만 주입한다.
- Actions Secrets 0 · API 키 0 · 계정·토큰 0. 스크립트 로그에는 경로·상태코드·바이트 수만 찍는다(베이스 URL 미출력).
- `revenue-os/summary` 원문에 섞여 있는 내부 저장소 메타(`storage`·`honesty`)는 **복사하지 않는다**(코드의 `REV_DROP_TOP`).
- 모든 문자열은 복사 전 스크럽: 이메일 → `[메일 생략]`, 휴대전화 → `[연락처 생략]`, `email/phone/token/password/secret…` 키 이름은 제거.

### Repository Variable 설정 (1회)

```bash
gh variable set HQ_SNAP_API_BASE -R wewinjps/captain-hq-engine -b "<공개 조회 API 베이스>"
# GitHub 웹: Settings → Secrets and variables → Actions → Variables → New repository variable (Name: HQ_SNAP_API_BASE)
```

---

## 2. 스냅샷 스크립트 (`scripts/hq_snapshot.py`)

```bash
python3 scripts/hq_snapshot.py --dry-run   # 조회·트림·용량 검증만 (파일 쓰기 0)
python3 scripts/hq_snapshot.py             # data/hq_snapshot.json · data/hq_history.json 갱신
python3 scripts/hq_snapshot.py --no-commit  # GitHub Actions 에서도 git 커밋·푸시 생략
```

- 표준 라이브러리만 사용(`urllib` + `gzip`) — pip install 0건. GitHub Actions 는 Python 3.11.
- GitHub Actions 러너(`GITHUB_ACTIONS=true`)에서는 파일을 쓴 뒤 `data/` 두 파일만 스테이징해 **변경이 있을 때만** `🏢 hq snapshot (KST) [skip ci]` 커밋 → `pull --rebase --autostash` → 푸시한다. 변경이 없으면 커밋을 생략한다. (워크플로는 `python3 scripts/hq_snapshot.py` 한 줄만 실행 — 커밋 스텝 없음)
- Actions 로그에는 경로·상태코드·바이트 수·`[ok]/[fail]` 만 찍는다. 베이스 URL·토큰·비밀값은 출력하지 않는다.
- 재시도 2회 · 타임아웃 30~40초 · 에코 10호는 ThreadPool 10 병렬(Cloudflare 직결).
- **실패 시 직전 스냅샷 보존**: 소스별로 실패하면 이전 파일의 해당 섹션을 그대로 두고 `stale: true` + `stale_sources: [...]` 로 표시한다.
  모든 소스가 실패하면 파일을 덮어쓰지 않고 종료코드 1로 끝난다.
- **용량 캡(10진 KB 기준 · 초과 시 쓰기 거부, 직전 파일 보존)**

| 파일 | 캡 | 내용 |
|---|---|---|
| centers/public 트림 | **≤ 40KB** | 초과 시 센터별 top 목록 제거 + inbox/top 축소 후 재계산 |
| `data/hq_snapshot.json` | **≤ 60KB** | 초과 시 단계 트림(센터 top → top 8/4/0 → inbox 12/6/0 → 보드 최소화) |
| `data/hq_history.json` | **≤ 240KB** | 초과 시 오래된 날짜부터 월별 롤업으로 접음 |
| `data/` 합계 | **≤ 300KB** | 두 파일 합이 넘으면 쓰지 않고 종료코드 1 |

### `hq_history.json` 형식 (365일 → 월별 롤업)

```jsonc
{
  "schema": 1,
  "updated_at": "2026-12-29T04:30:00+09:00",
  "days": [
    {
      "d": "2026-12-29", "at": "2026-12-29T04:30:00+09:00",
      "rev": 0, "tr": 0,                  // 실매출(누적) · 오늘 매출
      "w": 25, "a": 0, "o": 64, "e": 30,  // 승인 대기 · 승인 · 기회 · 엘리트
      "q": 39, "ev": 6547279994,          // 큐 · 기대수익 합(예상치)
      "eu": 10, "et": 10,                 // 에코 up / 전체
      "pub": 4, "tp": 231, "v": 6542,     // 오늘 발행 · 누적 발행(고유) · 누적 조회
      "cl": 0, "od": 0, "cm": 0,          // 클릭 · 주문 · 순매출
      "cpub": 0, "ccl": 0, "cod": 0, "ccm": 0, // 쿠팡 발행 LIVE · 링크클릭 · 주문 · 커미션
      "c": { "1": [8, 8, 0, 0, 64.5] }    // 센터별 [큐, 승인대기, 승인, 실매출, top_os] × 10센터
    }
  ],
  "months": [
    {
      "m": "2025-12", "n": 31, "from": "2025-12-01", "to": "2025-12-31",
      "sum":   { "rev": 0, "tr": 0, "pub": 123, "cl": 0, "od": 0, "cm": 0, "ccl": 0, "cod": 0, "ccm": 0 },
      "first": { "w": 20, "a": 0, "o": 60, "e": 30, "q": 39, "ev": 0, "eu": 10, "et": 10, "tp": 100, "v": 1000, "cpub": 0 },
      "last":  { "w": 20, "a": 0, "o": 60, "e": 30, "q": 39, "ev": 0, "eu": 10, "et": 10, "tp": 231, "v": 6542, "cpub": 0 },
      "c_last": { "1": [8, 8, 0, 0, 64.5] }
    }
  ]
}
```

- **같은 날짜**(KST `YYYY-MM-DD`)는 레코드 1개만 유지하고 값만 갱신한다.
- 보존 일별 레코드가 **365일을 넘으면** 가장 오래된 날부터 `YYYY-MM` 월 레코드로 접는다.
  월 레코드는 **흐름값 합(`sum`)** · **월초/월말 게이지(`first`/`last`)** · **월말 센터 상태(`c_last`)** 를 남겨 정보 손실을 최소화하고, 원본 일별 값은 git 이력에 그대로 남는다.
- 그래도 240KB 를 넘으면 오래된 날짜부터 추가로 접는다.

### `hq_snapshot.json` 섹션

`schema` · `generated_at` · `day` · `stale` · `stale_sources` · `sources`(소스별 ok/http/at/raw_bytes/trim_bytes/ms) ·
`centers`(at·build·counts·summary·items[10] — 각 센터 stats + top 2 기회) · `inbox`(승인 대기 최대 20건) · `top`(최대 10건) ·
`revenue`(kpi·channels·top·first_target·guardrails·kill_switch·watchdog) · `echoes`(1~10호 healthz 직접 조회값) ·
`fleet`(summary·echoes 10·funnel) · `coupang`(kpi·top_products 10·winners·qa·honesty)

---

## 3. 정적 대시보드 (`index.html` · `home.css` · `home.js`)

- **읽기 전용**: 승인 대기 · 10센터 KPI · 실매출/Revenue OS · 에코 1~10호 live · 함대/쿠팡 보드 요약 · 일별 이력 추이(스파크라인 5종 + 표 + 월별 롤업).
- **데이터 경로**: 첫 로드와 **60초마다** `./data/hq_snapshot.json?t=` · `./data/hq_history.json?t=` 만 `fetch(..., {cache:"no-store"})`. 외부 API·다른 출처 요청 **0건**.
- **상태 배지**: `LIVE`(스냅샷 ≤20분) / `SYNC`(20~45분) / `STALE`(>45분 또는 `stale:true`) / `OFFLINE`(불러오기 실패 → 로컬 캐시 표시).
- **CSP**(`index.html` meta): `default-src 'self'; connect-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'` — 외부 스크립트·폰트·이미지 0, 인라인 스크립트·스타일 0.

### `localStorage` — `hq2.*` 네임스페이스만 사용

| 키 | 내용 | 저장 형식 |
|---|---|---|
| `hq2.snapshot.v1` | 마지막 스냅샷 | `z1:` + base64(deflate-raw) · 미지원 시 `r1:` + 원문 JSON |
| `hq2.history.v1` | 일별 이력 | 동일 |
| `hq2.settings.v1` | 표시 설정(`{sort: "no"|"await"|"os"|"ev"}`) | 동일 |
| `hq2.updated.v1` | 마지막 성공 시각 + 압축 전/후 바이트 | 동일 |

- `CompressionStream("deflate-raw")` 가용 시 자동 압축, 미지원 브라우저는 원문 폴백(`r1:`) — `DecompressionStream` 으로 읽을 때 자동 판별.
- **1MB 하드 가드**: `hq2.*` 합계가 1MB 를 넘으려 하면 오래된 이력 캐시(`hq2.history.v1`)부터 prune 후 재저장.
- **QuotaExceededError 방어**: 저장 실패 시 이력 캐시 prune → 1회 재시도 → 그래도 실패하면 메모리에만 표시하고 배너 안내.
- 다른 앱 키(`cpt.*` · `dwn.*` · `fth.*` · `dbg.*` · `cs.*` · `mps.*` 등)는 **읽기·쓰기 0**. `wewinjps.github.io` 동일 출처를 공유하므로 `hq2.` 접두어로만 격리한다.
- 캐시 정보 패널에서 키별 바이트·압축 모드·압축률(`원문 → 저장`)을 확인할 수 있다.

### 버튼

- `↻ 새로고침` — 즉시 자기 `data/*.json` 재조회.
- `⬇ JSON 백업` — `hq-backup-YYYYMMDD-HHmm.json` 내려받기(스냅샷·이력·설정).
- `⬆ 복원` — 백업 JSON 선택 → `hq2.*` 에 복원 후 재렌더.
- `🗑 캐시 초기화` — **2중 확인**(첫 클릭 → 5초 내 한 번 더 클릭) → 모든 `hq2.*` 삭제 → 정적 데이터 재조회.
- `관리 작업은 기존 관제 화면에서 ↗` — 기존 `captain-command/hq.html` 새 탭 링크(쓰기·승인은 그곳에서만).

---

## 4. 검증 체크리스트

| 항목 | 방법 |
|---|---|
| 파이썬 컴파일 | `python3 -m py_compile scripts/hq_snapshot.py` |
| JS 문법 | 브라우저 콘솔 오류 0 (또는 `esprima` 파싱) |
| 드라이런 | `HQ_SNAP_API_BASE=<base> python3 scripts/hq_snapshot.py --dry-run` |
| 365일 롤업 | 800일 시뮬레이션 → `≤ 240KB` · `days=365` · `months>0` · 같은 날짜 1레코드 유지 |
| Actions | 수동 2회 연속 실행 성공 → 커밋 2회 · 같은 날짜 레코드 1개 유지 |
| 라이브 | `https://wewinjps.github.io/captain-hq-engine/` HTTP 200 · PC/모바일 스크린샷 · 콘솔 오류 0 |
| 네트워크 | 페이지가 요청하는 출처는 자기 GitHub Pages(`/captain-hq-engine/data/*.json`) 뿐 |
| 평문 0 | 시크릿 패턴·비번·이메일/연락처·내부 호스트 문자열 grep 0 |
| 기존 저장소 | 다른 저장소 커밋·수정 0 |

---

## 5. 되돌리기

| 상황 | 조치 | 손실 |
|---|---|---|
| 스냅샷 이상 | `gh workflow disable "HQ Snapshot" -R wewinjps/captain-hq-engine` → 페이지는 직전 스냅샷 STALE 표시 | 0 |
| 페이지 장애 | 런처 링크를 기존 화면으로 원복(1줄) — 기존 화면은 무수정 병존 | 0 |
| 완전 철회 | 저장소 archive/삭제 — 외부 시스템에 남긴 흔적 0 | 0 |
| 공개 데이터 이상 | 워크플로 disable → 해당 커밋 `git revert` → 트림 화이트리스트 재검토 | 0 |

---

*비밀번호·키·토큰·연락처·내부 메모는 이 저장소 어디에도 없다. 모든 수치는 공개 조회 응답을 트림한 것이며, 예상치(EV 등)는 실매출이 아니다.*
