#!/usr/bin/env python3
"""🏢 hq_history.json 365일 롤업 시뮬레이션 (표준 라이브러리만 · 네트워크 0)

data/hq_snapshot.json 을 기준으로 800일치 일별 레코드를 만들어 update_history() 를
순차 적용하며 다음을 검증한다.

  1. 같은 날짜(KST) 레코드는 1개만 유지되고 값만 갱신된다.
  2. 보존 일별 레코드는 365일을 넘지 않는다.
  3. 365일 초과분은 YYYY-MM 월별 레코드로 무손실 롤업(흐름 합 + 월초/월말 게이지)된다.
  4. 어떤 시점에도 hq_history.json ≤ 240KB · data 합계 ≤ 300KB.
"""
import importlib.util
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("hq_snapshot", ROOT / "scripts" / "hq_snapshot.py")
hq = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hq)


def main():
    snap = json.loads((ROOT / "data" / "hq_snapshot.json").read_text(encoding="utf-8"))
    snap_bytes = (ROOT / "data" / "hq_snapshot.json").stat().st_size
    base = datetime(2025, 1, 1, 9, 0, tzinfo=hq.KST)
    hist = None
    log = lambda m: None  # noqa: E731
    max_hist = 0
    checkpoints = {}
    for i in range(800):
        dt = base + timedelta(days=i)
        rec = hq.make_day_record(snap, dt)
        rec["o"] = 60 + (i % 7)
        rec["w"] = 20 + (i % 5)
        rec["pub"] = i % 5
        rec["tr"] = 1000 * (i % 3)
        rec["rev"] = 1000 * (i % 3)
        hist, _rolled = hq.update_history(hist, rec, log)
        hb = len(hq.dumps(hist).encode("utf-8"))
        max_hist = max(max_hist, hb)
        if i + 1 in (1, 30, 365, 366, 400, 500, 800):
            checkpoints[i + 1] = {
                "history_bytes": hb,
                "data_total_bytes": hb + snap_bytes,
                "days": len(hist["days"]),
                "months": len(hist["months"]),
                "range": hist["days"][0]["d"] + ".." + hist["days"][-1]["d"],
            }
            print("day %3d  history=%6dB  data_total=%6dB  days=%3d  months=%2d  range=%s" % (
                i + 1, hb, hb + snap_bytes, len(hist["days"]), len(hist["months"]), checkpoints[i + 1]["range"]))

    # 1) 같은 날짜 갱신
    last_dt = base + timedelta(days=799)
    rec2 = hq.make_day_record(snap, last_dt)
    rec2["w"] = 999
    h2, _ = hq.update_history(hist, rec2, log)
    same_day_ok = (len([d for d in h2["days"] if d["d"] == last_dt.strftime("%Y-%m-%d")]) == 1
                   and h2["days"][-1]["w"] == 999)

    # 2) 월별 롤업 보존 확인 (첫 월 = 2025-01, 31일)
    m0 = hist["months"][0]
    rollup_ok = (m0["m"] == "2025-01" and m0["n"] == 31 and m0["from"] == "2025-01-01" and m0["to"] == "2025-01-31"
                 and "sum" in m0 and "first" in m0 and "last" in m0 and "c_last" in m0)

    # 3) 크기 캡
    cap_ok = max_hist <= hq.CAP_HISTORY and (max_hist + snap_bytes) <= hq.CAP_TOTAL
    days_cap_ok = checkpoints[800]["days"] <= hq.MAX_DAYS

    print("-" * 72)
    print("same_day_single_record_updated: %s" % ("PASS" if same_day_ok else "FAIL"))
    print("monthly_rollup_lossless_fields: %s (m=%s n=%s %s~%s)" % ("PASS" if rollup_ok else "FAIL", m0["m"], m0["n"], m0["from"], m0["to"]))
    print("days_le_365: %s (%d)" % ("PASS" if days_cap_ok else "FAIL", checkpoints[800]["days"]))
    print("history_le_240KB: %s (max %dB / cap %dB)" % ("PASS" if max_hist <= hq.CAP_HISTORY else "FAIL", max_hist, hq.CAP_HISTORY))
    print("data_total_le_300KB: %s (max %dB / cap %dB, snapshot %dB)" % ("PASS" if (max_hist + snap_bytes) <= hq.CAP_TOTAL else "FAIL", max_hist + snap_bytes, hq.CAP_TOTAL, snap_bytes))
    ok = same_day_ok and rollup_ok and days_cap_ok and cap_ok
    print("RESULT: %s" % ("ALL PASS" if ok else "FAIL"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
