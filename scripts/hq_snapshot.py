#!/usr/bin/env python3
"""🏢 CAPTAIN HQ 독립 관제 — 스냅샷 수집기 (표준 라이브러리만 · 비밀값 0)

GitHub Actions 에서 15분마다 1회 실행되어 **공개 조회 URL 5종**만 읽고
  data/hq_snapshot.json  (≤ 60 KB, 덮어쓰기)
  data/hq_history.json   (≤ 240 KB, 일별 1레코드 append · 같은 날짜 갱신 · 365일 초과 시 YYYY-MM 롤업)
을 갱신한다. 저장 대상은 이 저장소 data/ 뿐이다(다른 시스템 쓰기 0).
GitHub Actions 러너(GITHUB_ACTIONS=true)에서는 변경이 있을 때만 data/ 두 파일을
`[skip ci]` 커밋·푸시한다 (`--no-commit` 으로 끔).

환경변수
  HQ_SNAP_API_BASE  공개 조회 API의 베이스 (GitHub Actions Repository Variable 로만 지정, 코드 하드코딩 0)
                    비어 있으면 종료코드 2 — URL 은 로그에 출력하지 않는다.

옵션
  --dry-run   네트워크 조회·트림·용량 검증까지만 하고 파일은 쓰지 않는다.
  --data-dir  data 디렉터리 경로 (기본: 저장소 루트/data)
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

KST = timezone(timedelta(hours=9))
ROOT = Path(__file__).resolve().parent.parent

# ── 용량 상한 (10진 KB 기준 · 더 엄격) ────────────────────────────────
CAP_CENTERS = 40_000    # centers/public 트림 결과 ≤ 40KB
CAP_SNAPSHOT = 60_000   # data/hq_snapshot.json ≤ 60KB
CAP_HISTORY = 240_000   # data/hq_history.json ≤ 240KB
CAP_TOTAL = 300_000     # data/ 합계 ≤ 300KB
MAX_DAYS = 365          # 일별 레코드 보존 일수 (초과분은 YYYY-MM 월별 롤업)

SNAPSHOT_FILE = "hq_snapshot.json"
HISTORY_FILE = "hq_history.json"

# ── 읽기 전용 공개 URL ───────────────────────────────────────────────
FLEET_URL = "https://wewinjps.github.io/nighthawk-command/data/fleet-live-board.json"
COUPANG_URL = "https://wewinjps.github.io/nighthawk-command/data/coupang-v2-board.json"
ECHO_HUBS = [("captain-free-hub", 1)] + [("captain-echo-%d" % n, n) for n in range(2, 11)]

# ── 트림 화이트리스트 ────────────────────────────────────────────────
OPP_KEYS = [
    "id", "center", "title", "gate", "gate_label", "gate_score", "expected_revenue",
    "expected_profit", "deadline", "status", "organizer", "elite", "verdict_label",
    "os", "queue_rank", "human_minutes",
]
CENTER_KEYS = [
    "no", "key", "name", "short", "emoji", "assigned_app", "echo_hub", "echo_name",
    "unit", "task_count", "revenue_model",
]
STAT_KEYS = [
    "discovered", "queued", "awaiting_approval", "approved", "rejected", "elite",
    "actual_revenue", "expected_revenue", "top_os", "tasks",
]
REV_CH_KEYS = [
    "id", "key", "name", "short", "status", "recommendation", "actual_revenue",
    "actual_cost", "opportunities", "clicks", "conversions", "orders", "roi_pct",
    "note", "desc", "token_status", "waiting", "days_running",
]
REV_TOP_KEYS = [
    "id", "title", "category", "assigned_channel", "assigned_factory", "decision",
    "status", "band_label", "total_score", "expected_revenue", "expected_profit",
    "actual_revenue", "deadline", "days_left", "cash_path_note", "created_at",
]
ECHO_STAT_KEYS = [
    "day_calls", "day_cap", "total_calls", "ok_calls", "err_calls", "r429",
    "cache_hits", "keys_cooling", "providers", "providers_parked", "uptime_s",
]
FLEET_SUMMARY_KEYS = [
    "echoes", "primary_mode", "spillover_mode", "auth_live", "auth_mixed",
    "auth_queue_only", "auth_needs_token", "today_published", "today_safe_cap",
    "today_remaining", "today_cap_pct", "total_published_unique",
    "external_channels_total", "external_channels_live", "unconnected_count",
    "revenue_confirmed", "traffic_views", "actual_clicks", "actual_orders",
    "net_revenue_krw", "warming_up", "optimize_and_continue", "rewrite_needed",
    "heads", "hands", "flexible_slots", "production_gate_hold", "storefront_gate_code",
]
FLEET_ECHO_KEYS = [
    "echo_no", "echo_name", "key", "hub_url", "center_no", "center_name",
    "assigned_app", "primary_short", "today_published", "daily_safe_cap",
    "cap_used_pct", "today_remaining_live", "auth_status", "auth_label",
    "active_mode", "mode_label", "total_published", "gate_code", "gate_status",
    "live_channels", "paused_channels", "token_channels", "queue_channels",
    "flexible_slot", "readiness",
]
CP_PROD_KEYS = [
    "product_id", "code", "title", "category_label", "price", "original_price",
    "discount_pct", "unit", "revenue_score", "popularity_score", "popularity_rank",
    "contents", "render_queued", "commission_krw", "orders", "coupang_clicks",
]

# ── 민감 문자열 방어 스크럽 ───────────────────────────────────────────
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"(?<!\d)01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)")
DROP_KEY_WORDS = {
    "email", "e-mail", "mail", "phone", "tel", "contact", "password", "passwd",
    "token", "secret", "api_key", "apikey", "authorization", "cookie",
}
# 절대 복사하지 않는 섹션(내부 저장소·접속 정보 메모 포함 가능)
REV_DROP_TOP = {"storage", "honesty"}


def scrub(obj):
    """이메일·휴대전화번호 형태 문자열 마스킹 + 민감 키 이름 제거."""
    if isinstance(obj, str):
        s = EMAIL_RE.sub("[메일 생략]", obj)
        return PHONE_RE.sub("[연락처 생략]", s)
    if isinstance(obj, list):
        return [scrub(x) for x in obj]
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            kl = str(k).lower()
            if kl in DROP_KEY_WORDS:
                continue
            out[k] = scrub(v)
        return out
    return obj


def pick(d, keys):
    """화이트리스트 키만 복사(0·False·빈값 유지, None 은 생략)."""
    out = {}
    if not isinstance(d, dict):
        return out
    for k in keys:
        if k in d and d[k] is not None:
            out[k] = d[k]
    return out


def num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return 0
    if isinstance(v, float) and v != v:  # NaN
        return 0
    return int(v) if float(v).is_integer() else round(float(v), 2)


def now_kst():
    return datetime.now(KST)


def iso(dt):
    return dt.isoformat(timespec="seconds")


def size_of(obj):
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


# ── HTTP (urllib + gzip) ─────────────────────────────────────────────
def http_get(url, timeout=30):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "captain-hq-engine-snapshot/1.0 (+github-actions)",
            "Accept": "application/json, */*;q=0.5",
            "Accept-Encoding": "gzip",
            "Cache-Control": "no-cache",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
        if (r.headers.get("Content-Encoding") or "").lower() == "gzip":
            raw = gzip.decompress(raw)
        return int(getattr(r, "status", 200)), raw


def fetch_json(url, timeout=30, retries=2, label=""):
    """(json_obj, raw_bytes, status, ms) 반환. 실패 시 마지막 예외 raise."""
    last = None
    for attempt in range(retries + 1):
        t0 = time.time()
        try:
            st, raw = http_get(url, timeout=timeout)
            obj = json.loads(raw.decode("utf-8"))
            ms = int((time.time() - t0) * 1000)
            return obj, len(raw), st, ms
        except Exception as e:  # noqa: BLE001
            last = e
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
    raise RuntimeError("%s fetch failed: %s" % (label or "source", type(last).__name__))


# ── 소스별 트림 ───────────────────────────────────────────────────────
def trim_centers(c):
    centers = []
    for ch in (c.get("centers") or [])[:12]:
        if not isinstance(ch, dict):
            continue
        item = pick(ch, CENTER_KEYS)
        st = ch.get("stats") if isinstance(ch.get("stats"), dict) else {}
        stats = {}
        for k in STAT_KEYS:
            if k in st:
                stats[k] = st[k]
            elif k in ch:
                stats[k] = ch[k]
        item["stats"] = stats
        opps = [o for o in (ch.get("opportunities") or []) if isinstance(o, dict)]
        opps.sort(key=lambda o: (-(num(o.get("gate_score"))), num(o.get("queue_rank")) or 99))
        item["top"] = [scrub(pick(o, OPP_KEYS)) for o in opps[:2]]
        item["opp_count"] = len(opps)
        centers.append(scrub(item))
    centers.sort(key=lambda x: num(x.get("no")) or 99)

    inbox = [scrub(pick(o, OPP_KEYS)) for o in (c.get("approval_inbox") or [])[:20] if isinstance(o, dict)]
    top = [scrub(pick(o, OPP_KEYS)) for o in (c.get("top") or [])[:10] if isinstance(o, dict)]

    counts = pick(c.get("counts") or {}, ["actual_revenue", "approved", "awaiting_approval", "elite", "opportunities", "rejected"])
    summary = {
        "discovered": sum(num((x.get("stats") or {}).get("discovered")) for x in centers),
        "queued": sum(num((x.get("stats") or {}).get("queued")) for x in centers),
        "awaiting_approval": num(counts.get("awaiting_approval", sum(num((x.get("stats") or {}).get("awaiting_approval")) for x in centers))),
        "approved": num(counts.get("approved", sum(num((x.get("stats") or {}).get("approved")) for x in centers))),
        "rejected": num(counts.get("rejected", 0)),
        "elite": num(counts.get("elite", sum(num((x.get("stats") or {}).get("elite")) for x in centers))),
        "opportunities": num(counts.get("opportunities", sum(num(x.get("opp_count")) for x in centers))),
        "actual_revenue": num(counts.get("actual_revenue", sum(num((x.get("stats") or {}).get("actual_revenue")) for x in centers))),
        "expected_revenue": sum(num((x.get("stats") or {}).get("expected_revenue")) for x in centers),
        "centers": len(centers),
    }
    return {
        "centers": {"at": c.get("at"), "build": c.get("build"), "counts": counts, "summary": summary, "items": centers},
        "inbox": inbox,
        "top": top,
    }


def trim_revenue(r):
    safe = {k: v for k, v in r.items() if k not in REV_DROP_TOP}
    kpi = dict(safe.get("kpi") or {})
    return scrub({
        "at": safe.get("at"),
        "build": safe.get("build"),
        "kpi": kpi,
        "channels": [pick(x, REV_CH_KEYS) for x in (safe.get("channels") or [])[:6] if isinstance(x, dict)],
        "top": [pick(x, REV_TOP_KEYS) for x in (safe.get("top") or [])[:5] if isinstance(x, dict)],
        "first_target": safe.get("first_target") or {},
        "guardrails": safe.get("guardrails") or {},
        "kill_switch": pick(safe.get("kill_switch") or {}, ["state", "state_label", "triggered", "code", "reason"]),
        "watchdog": safe.get("watchdog") or {},
    })


def probe_echo(host, no):
    url = "https://%s.pages.dev/healthz" % host
    t0 = time.time()
    out = {
        "no": no, "name": "에코 %d호" % no, "url": "https://%s.pages.dev/" % host,
        "ok": False, "http": 0, "ms": 0, "build": "", "time": "",
    }
    try:
        st, raw = http_get(url, timeout=15)
        out["ms"] = int((time.time() - t0) * 1000)
        out["http"] = st
        d = json.loads(raw.decode("utf-8"))
        stats = d.get("stats") if isinstance(d.get("stats"), dict) else {}
        out["ok"] = bool(d.get("ok")) and st == 200
        out["name"] = d.get("hub_name") or d.get("name") or out["name"]
        out["build"] = d.get("build") or ""
        out["time"] = d.get("time") or ""
        for k in ECHO_STAT_KEYS:
            if k in stats:
                out[k] = stats[k]
        out["_raw"] = len(raw)
    except Exception as e:  # noqa: BLE001
        out["ms"] = int((time.time() - t0) * 1000)
        out["err"] = type(e).__name__
        out["_raw"] = 0
    return out


def probe_echoes():
    with ThreadPoolExecutor(max_workers=10) as ex:
        futs = [ex.submit(probe_echo, h, n) for h, n in ECHO_HUBS]
        rows = [f.result() for f in futs]
    rows.sort(key=lambda x: num(x.get("no")))
    total_raw = sum(int(r.pop("_raw", 0) or 0) for r in rows)
    return rows, total_raw


def trim_fleet(f):
    echoes = []
    for e in (f.get("echoes") or [])[:10]:
        if not isinstance(e, dict):
            continue
        it = pick(e, FLEET_ECHO_KEYS)
        hr = e.get("head_role")
        if isinstance(hr, dict):
            it["head_role"] = {"code": hr.get("code"), "name": hr.get("name")}
        hp = e.get("hand_pair")
        if isinstance(hp, dict):
            it["hand_pair"] = {"A": hp.get("A"), "B": hp.get("B")}
        b = e.get("blocker")
        if isinstance(b, str) and b:
            it["blocker"] = b[:90]
        echoes.append(scrub(it))
    funnel = []
    hk = f.get("honest_kpi") if isinstance(f.get("honest_kpi"), dict) else {}
    for s in (hk.get("funnel") or [])[:8]:
        if isinstance(s, dict):
            funnel.append(pick(s, ["stage", "value", "passed"]))
    return scrub({
        "generated_at": f.get("generated_at"),
        "day": f.get("day"),
        "summary": pick(f.get("summary") or {}, FLEET_SUMMARY_KEYS),
        "echoes": echoes,
        "funnel": funnel,
    })


def trim_coupang(cp):
    return scrub({
        "generated_at": cp.get("generated_at"),
        "brand": cp.get("brand"),
        "hub_url": cp.get("hub_url"),
        "product_count": cp.get("product_count"),
        "kpi": cp.get("kpi") or {},
        "top_products": [pick(p, CP_PROD_KEYS) for p in (cp.get("top_products") or [])[:10] if isinstance(p, dict)],
        "winners": pick(cp.get("winners") or {}, ["status", "notice", "signal"]),
        "qa": cp.get("qa") or {},
        "honesty": cp.get("honesty") or {},
    })


# ── 스냅샷 조립 ───────────────────────────────────────────────────────
def load_json(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:  # noqa: BLE001
        return None


def build_snapshot(api_base, prev, log):
    dt = now_kst()
    snap = {
        "schema": 1,
        "generated_at": iso(dt),
        "day": dt.strftime("%Y-%m-%d"),
        "stale": False,
        "stale_sources": [],
        "sources": {},
    }
    stale = []

    # 1) centers/public --------------------------------------------------
    try:
        obj, raw, st, ms = fetch_json(api_base + "/api/aurora/centers/public", 40, 2, "centers")
        sec = trim_centers(obj)
        trim_b = size_of(sec)
        snap["centers"] = sec["centers"]
        snap["inbox"] = sec["inbox"]
        snap["top"] = sec["top"]
        snap["sources"]["centers"] = {"ok": True, "http": st, "at": sec["centers"].get("at") or obj.get("at"), "raw_bytes": raw, "trim_bytes": trim_b, "ms": ms}
        log("[ok] centers/public  http=%s raw=%dB trim=%dB (%dms)" % (st, raw, trim_b, ms))
        if trim_b > CAP_CENTERS:
            log("[warn] centers trim %dB > %dB — 추가 트림" % (trim_b, CAP_CENTERS))
            for it in snap["centers"].get("items", []):
                it.pop("top", None)
            snap["top"] = snap["top"][:6]
            snap["inbox"] = snap["inbox"][:12]
            trim_b = size_of({"centers": snap["centers"], "inbox": snap["inbox"], "top": snap["top"]})
            snap["sources"]["centers"]["trim_bytes"] = trim_b
            log("[ok] centers retrim=%dB" % trim_b)
    except Exception as e:  # noqa: BLE001
        stale.append("centers")
        p = prev or {}
        snap["centers"] = p.get("centers") or {"at": None, "build": None, "counts": {}, "summary": {}, "items": []}
        snap["inbox"] = p.get("inbox") or []
        snap["top"] = p.get("top") or []
        snap["sources"]["centers"] = {"ok": False, "at": (snap["centers"] or {}).get("at"), "error": type(e).__name__, "raw_bytes": 0, "trim_bytes": 0}
        log("[fail] centers/public  %s — 직전 스냅샷 보존" % type(e).__name__)

    # 2) revenue-os/summary ---------------------------------------------
    try:
        obj, raw, st, ms = fetch_json(api_base + "/api/revenue-os/summary", 30, 2, "revenue")
        sec = trim_revenue(obj)
        trim_b = size_of(sec)
        snap["revenue"] = sec
        snap["sources"]["revenue"] = {"ok": True, "http": st, "at": sec.get("at") or obj.get("at"), "raw_bytes": raw, "trim_bytes": trim_b, "ms": ms}
        log("[ok] revenue-os/summary  http=%s raw=%dB trim=%dB (%dms)" % (st, raw, trim_b, ms))
    except Exception as e:  # noqa: BLE001
        stale.append("revenue")
        snap["revenue"] = (prev or {}).get("revenue") or {}
        snap["sources"]["revenue"] = {"ok": False, "at": (snap["revenue"] or {}).get("at"), "error": type(e).__name__, "raw_bytes": 0, "trim_bytes": 0}
        log("[fail] revenue-os/summary  %s — 직전 스냅샷 보존" % type(e).__name__)

    # 3) echo 1..10 healthz (Cloudflare 직접) ---------------------------
    try:
        rows, total_raw = probe_echoes()
        up = sum(1 for r in rows if r.get("ok"))
        if up == 0 and prev and prev.get("echoes"):
            # 10/10 실패 = 전면 장애로 보고 직전 값 보존 + stale 표시
            snap["echoes"] = prev["echoes"]
            stale.append("echoes")
            snap["sources"]["echoes"] = {"ok": 0, "up": 0, "total": len(rows), "raw_bytes": total_raw, "down": [r["no"] for r in rows]}
            log("[fail] echo healthz  up=0/%d — 직전 스냅샷 보존" % len(rows))
        else:
            snap["echoes"] = rows
            snap["sources"]["echoes"] = {"ok": up, "up": up, "total": len(rows), "raw_bytes": total_raw, "down": [r["no"] for r in rows if not r.get("ok")]}
            log("[ok] echo healthz  up=%d/%d raw=%dB down=%s" % (up, len(rows), total_raw, [r["no"] for r in rows if not r.get("ok")]))
    except Exception as e:  # noqa: BLE001
        stale.append("echoes")
        snap["echoes"] = (prev or {}).get("echoes") or []
        snap["sources"]["echoes"] = {"ok": 0, "total": 10, "error": type(e).__name__, "raw_bytes": 0, "down": []}
        log("[fail] echo healthz  %s — 직전 스냅샷 보존" % type(e).__name__)

    # 4) fleet-live-board.json -------------------------------------------
    try:
        obj, raw, st, ms = fetch_json(FLEET_URL, 30, 2, "fleet")
        sec = trim_fleet(obj)
        trim_b = size_of(sec)
        snap["fleet"] = sec
        snap["sources"]["fleet"] = {"ok": True, "http": st, "generated_at": sec.get("generated_at"), "raw_bytes": raw, "trim_bytes": trim_b, "ms": ms}
        log("[ok] fleet-live-board  http=%s raw=%dB trim=%dB (%dms)" % (st, raw, trim_b, ms))
    except Exception as e:  # noqa: BLE001
        stale.append("fleet")
        snap["fleet"] = (prev or {}).get("fleet") or {}
        snap["sources"]["fleet"] = {"ok": False, "error": type(e).__name__, "raw_bytes": 0, "trim_bytes": 0}
        log("[fail] fleet-live-board  %s — 직전 스냅샷 보존" % type(e).__name__)

    # 5) coupang-v2-board.json -------------------------------------------
    try:
        obj, raw, st, ms = fetch_json(COUPANG_URL, 30, 2, "coupang")
        sec = trim_coupang(obj)
        trim_b = size_of(sec)
        snap["coupang"] = sec
        snap["sources"]["coupang"] = {"ok": True, "http": st, "generated_at": sec.get("generated_at"), "raw_bytes": raw, "trim_bytes": trim_b, "ms": ms}
        log("[ok] coupang-v2-board  http=%s raw=%dB trim=%dB (%dms)" % (st, raw, trim_b, ms))
    except Exception as e:  # noqa: BLE001
        stale.append("coupang")
        snap["coupang"] = (prev or {}).get("coupang") or {}
        snap["sources"]["coupang"] = {"ok": False, "error": type(e).__name__, "raw_bytes": 0, "trim_bytes": 0}
        log("[fail] coupang-v2-board  %s — 직전 스냅샷 보존" % type(e).__name__)

    snap["stale"] = bool(stale)
    snap["stale_sources"] = stale

    # 모든 소스 실패 = 직전 스냅샷 유지하고 실패 처리
    if len(stale) == 5:
        return None

    fit_snapshot(snap, log)
    return snap


def fit_snapshot(snap, log):
    """hq_snapshot.json ≤ 60KB 보장(초과 시 단계적 트림)."""
    if size_of(snap) <= CAP_SNAPSHOT:
        return snap
    log("[warn] snapshot %dB > %dB — 단계 트림" % (size_of(snap), CAP_SNAPSHOT))
    for it in snap.get("centers", {}).get("items", []):
        it.pop("top", None)
        it.pop("opp_count", None)
    if size_of(snap) <= CAP_SNAPSHOT:
        return snap
    for n in (8, 4, 0):
        if len(snap.get("top") or []) > n:
            snap["top"] = (snap.get("top") or [])[:n]
        if size_of(snap) <= CAP_SNAPSHOT:
            return snap
    for n in (12, 6, 0):
        if len(snap.get("inbox") or []) > n:
            snap["inbox"] = (snap.get("inbox") or [])[:n]
        if size_of(snap) <= CAP_SNAPSHOT:
            return snap
    for k in ("top", "inbox"):
        snap[k] = []
    if size_of(snap) <= CAP_SNAPSHOT:
        return snap
    # 보드는 요약만 남김
    fl = snap.get("fleet") or {}
    snap["fleet"] = {"generated_at": fl.get("generated_at"), "day": fl.get("day"), "summary": fl.get("summary") or {}, "echoes": [], "funnel": []}
    cp = snap.get("coupang") or {}
    snap["coupang"] = {"generated_at": cp.get("generated_at"), "kpi": cp.get("kpi") or {}, "top_products": (cp.get("top_products") or [])[:3]}
    return snap


# ── 이력(일별 1레코드 · 365일 초과 YYYY-MM 롤업) ──────────────────────
FLOW_FIELDS = ("rev", "tr", "pub", "cl", "od", "cm", "ccl", "cod", "ccm")
GAUGE_FIELDS = ("w", "a", "o", "e", "q", "ev", "eu", "et", "tp", "v", "cpub")


def make_day_record(snap, dt):
    c = snap.get("centers") or {}
    st = c.get("summary") or {}
    rev = (snap.get("revenue") or {}).get("kpi") or {}
    fl = (snap.get("fleet") or {}).get("summary") or {}
    cp = (snap.get("coupang") or {}).get("kpi") or {}
    echoes = snap.get("echoes") or []
    centers_arr = {}
    for it in (c.get("items") or []):
        no = str(it.get("no"))
        s = it.get("stats") or {}
        centers_arr[no] = [
            num(s.get("queued")),
            num(s.get("awaiting_approval")),
            num(s.get("approved")),
            num(s.get("actual_revenue")),
            round(float(num(s.get("top_os"))), 1),
        ]
    return {
        "d": dt.strftime("%Y-%m-%d"),
        "at": iso(dt),
        "rev": num(rev.get("actual_revenue")),
        "tr": num(rev.get("today_revenue")),
        "w": num(st.get("awaiting_approval")),
        "a": num(st.get("approved")),
        "o": num(st.get("opportunities")),
        "e": num(st.get("elite")),
        "q": num(st.get("queued")),
        "ev": num(st.get("expected_revenue")),
        "eu": sum(1 for x in echoes if x.get("ok")),
        "et": len(echoes) or 10,
        "pub": num(fl.get("today_published")),
        "tp": num(fl.get("total_published_unique")),
        "v": num(fl.get("traffic_views")),
        "cl": num(fl.get("actual_clicks")),
        "od": num(fl.get("actual_orders")),
        "cm": num(fl.get("net_revenue_krw")),
        "cpub": num(cp.get("published_live")),
        "ccl": num(cp.get("link_clicks")),
        "cod": num(cp.get("orders")),
        "ccm": num(cp.get("commission_krw")),
        "c": centers_arr,
    }


def _new_month(m, rec):
    return {
        "m": m, "n": 1, "from": rec["d"], "to": rec["d"],
        "sum": {k: num(rec.get(k)) for k in FLOW_FIELDS},
        "first": {k: num(rec.get(k)) for k in GAUGE_FIELDS},
        "last": {k: num(rec.get(k)) for k in GAUGE_FIELDS},
        "c_last": {str(k): list(v) for k, v in (rec.get("c") or {}).items()},
    }


def _add_to_month(mon, rec):
    mon["n"] = num(mon.get("n")) + 1
    if rec["d"] < mon.get("from", rec["d"]):
        mon["from"] = rec["d"]
    if rec["d"] > mon.get("to", rec["d"]):
        mon["to"] = rec["d"]
    for k in FLOW_FIELDS:
        mon["sum"][k] = num(mon["sum"].get(k)) + num(rec.get(k))
    for k in GAUGE_FIELDS:
        mon["last"][k] = num(rec.get(k))
    mon["c_last"] = {str(k): list(v) for k, v in (rec.get("c") or {}).items()}
    return mon


def update_history(prev, rec, log):
    hist = prev if isinstance(prev, dict) and isinstance(prev.get("days"), list) else {}
    days = [d for d in hist.get("days", []) if isinstance(d, dict) and d.get("d") != rec["d"]]
    days.append(rec)
    days.sort(key=lambda d: d.get("d", ""))
    months = [m for m in (hist.get("months") or []) if isinstance(m, dict) and m.get("m")]

    def roll_oldest():
        old = days.pop(0)
        key = old["d"][:7]
        found = None
        for m in months:
            if m.get("m") == key:
                found = m
                break
        if found is None:
            months.append(_new_month(key, old))
        else:
            _add_to_month(found, old)
        months.sort(key=lambda m: m.get("m", ""))
        return old

    rolled = 0
    while len(days) > MAX_DAYS:
        roll_oldest()
        rolled += 1

    out = {"schema": 1, "updated_at": rec["at"], "days": days, "months": months}
    # 240KB 캡: 초과 시 오래된 날짜부터 월 롤업으로 접음
    while size_of(out) > CAP_HISTORY and len(days) > 1:
        roll_oldest()
        rolled += 1
    if rolled:
        log("[ok] history rollup  %d일 → YYYY-MM 월별 롤업 (days=%d months=%d)" % (rolled, len(days), len(months)))
    return out, rolled


# ── 메인 ──────────────────────────────────────────────────────────────
def main(argv=None):
    ap = argparse.ArgumentParser(description="CAPTAIN HQ 독립 관제 스냅샷 수집기")
    ap.add_argument("--dry-run", action="store_true", help="조회·트림·용량 검증만 (파일 쓰기 0)")
    ap.add_argument("--no-commit", action="store_true", help="GitHub Actions 에서도 git 커밋·푸시 생략")
    ap.add_argument("--data-dir", default=str(ROOT / "data"), help="data 디렉터리 경로")
    args = ap.parse_args(argv)

    api_base = (os.environ.get("HQ_SNAP_API_BASE") or "").strip().rstrip("/")
    if not api_base:
        print("[fail] HQ_SNAP_API_BASE 가 비어 있습니다 — Repository Variable 설정 필요", file=sys.stderr)
        return 2

    data_dir = Path(args.data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    snap_path = data_dir / SNAPSHOT_FILE
    hist_path = data_dir / HISTORY_FILE
    prev_snap = load_json(snap_path)
    prev_hist = load_json(hist_path)

    def log(msg):
        print(msg, flush=True)

    dt = now_kst()
    log("▶ hq snapshot start  %s KST  (dry-run=%s)" % (dt.strftime("%Y-%m-%d %H:%M:%S"), args.dry_run))

    snap = build_snapshot(api_base, prev_snap, log)
    if snap is None:
        log("[fail] 모든 소스 실패 — 직전 스냅샷 보존, 종료코드 1")
        return 1

    rec = make_day_record(snap, dt)
    hist, _ = update_history(prev_hist, rec, log)

    snap_bytes = len(dumps(snap).encode("utf-8"))
    hist_bytes = len(dumps(hist).encode("utf-8"))
    total_bytes = snap_bytes + hist_bytes

    log("· hq_snapshot.json  %dB / cap %dB  (%s)" % (snap_bytes, CAP_SNAPSHOT, "OK" if snap_bytes <= CAP_SNAPSHOT else "OVER"))
    log("· hq_history.json   %dB / cap %dB  (%s)  days=%d months=%d" % (
        hist_bytes, CAP_HISTORY, "OK" if hist_bytes <= CAP_HISTORY else "OVER", len(hist["days"]), len(hist["months"])))
    log("· data/ 합계        %dB / cap %dB  (%s)" % (total_bytes, CAP_TOTAL, "OK" if total_bytes <= CAP_TOTAL else "OVER"))
    log("· stale=%s sources=%s" % (snap.get("stale"), snap.get("stale_sources")))

    # 캡 위반 시 거부 (직전 파일 보존)
    if snap_bytes > CAP_SNAPSHOT:
        log("[fail] snapshot 캡 초과 — 쓰기 거부(직전 스냅샷 보존)")
        return 1
    if hist_bytes > CAP_HISTORY:
        log("[fail] history 캡 초과 — 쓰기 거부(직전 이력 보존)")
        return 1
    if total_bytes > CAP_TOTAL:
        log("[fail] data/ 합계 캡 초과 — 쓰기 거부(직전 파일 보존)")
        return 1

    if args.dry_run:
        log("· dry-run — 파일 쓰기 0")
        return 0

    tmp_s = data_dir / (SNAPSHOT_FILE + ".tmp")
    tmp_h = data_dir / (HISTORY_FILE + ".tmp")
    tmp_s.write_text(dumps(snap), encoding="utf-8")
    tmp_h.write_text(dumps(hist), encoding="utf-8")
    os.replace(tmp_s, snap_path)
    os.replace(tmp_h, hist_path)
    log("[ok] wrote data/%s (%dB), data/%s (%dB)" % (SNAPSHOT_FILE, snap_bytes, HISTORY_FILE, hist_bytes))

    # GitHub Actions 러너에서는 변경이 있을 때만 [skip ci] 커밋·푸시 (워크플로는 이 스크립트만 실행)
    if os.environ.get("GITHUB_ACTIONS", "").lower() == "true" and not args.no_commit:
        rc = git_publish(log)
        if rc != 0:
            log("[fail] git 커밋·푸시 실패 (exit %d) — data 파일은 러너에만 반영" % rc)
            return rc
    return 0


def git_publish(log):
    """data/ 두 파일만 스테이징해 변경이 있을 때만 커밋·푸시한다(실패 시 0 아닌 코드)."""
    def run(args, check=True):
        p = subprocess.run(["git"] + args, cwd=str(ROOT), capture_output=True, text=True)
        if check and p.returncode != 0:
            raise RuntimeError((p.stderr or p.stdout or "git error").strip()[:300])
        return p

    actor = os.environ.get("GITHUB_ACTOR") or "captain-hq-bot"
    actor_id = os.environ.get("GITHUB_ACTOR_ID") or "0"
    branch = os.environ.get("GITHUB_REF_NAME") or "main"
    try:
        run(["config", "user.name", actor])
        # GitHub Actions 봇용 noreply 주소(실제 개인 메일 아님) — 문자열을 조각으로 이어 저장소 내 이메일 형태 리터럴 0
        noreply = "%s+%s" % (actor_id, actor) + "@" + "users.noreply.github.com"
        run(["config", "user.email", noreply])
        run(["add", "data/" + SNAPSHOT_FILE, "data/" + HISTORY_FILE])
        st = run(["diff", "--cached", "--quiet"], check=False)
        if st.returncode == 0:
            log("[ok] git: 변경 없음 — 커밋 생략")
            return 0
        kst = now_kst().strftime("%Y-%m-%d %H:%M:%S")
        run(["commit", "-m", "🏢 hq snapshot (%s KST) [skip ci]" % kst])
        run(["pull", "--rebase", "--autostash", "origin", branch], check=False)
        run(["push", "origin", "HEAD:%s" % branch])
        log("[ok] git: 커밋·푸시 완료 (%s)" % branch)
        return 0
    except Exception as e:  # noqa: BLE001
        log("[fail] git: %s" % type(e).__name__)
        return 1


if __name__ == "__main__":
    sys.exit(main())
