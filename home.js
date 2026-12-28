/* 🏢 CAPTAIN HQ 독립 관제 — 정적 대시보드 (0원 · localStorage hq2.* 전용)
 *  · 자기 GitHub Pages 의 ./data/hq_snapshot.json · ./data/hq_history.json 만 읽는다 (외부 API 호출 0)
 *  · localStorage 는 hq2.* 네임스페이스만 사용 (cpt.* · dwn.* 등 기존 키 읽기/쓰기 0)
 *  · 값은 deflate-raw + base64 자동 압축 저장 (CompressionStream 미지원 시 원문 폴백)
 *  · 1MB 하드 가드 · QuotaExceededError 방어 · 60초 자동 재조회
 */
(function () {
  "use strict";

  var LS = {
    snap: "hq2.snapshot.v1",
    hist: "hq2.history.v1",
    set: "hq2.settings.v1",
    upd: "hq2.updated.v1"
  };
  var PREFIX = "hq2.";
  var HARD_LIMIT = 1024 * 1024;       // 1MB 하드 가드
  var REFRESH_MS = 60000;             // 60초마다 자기 정적 JSON 만 재조회
  var SNAP_URL = "./data/hq_snapshot.json";
  var HIST_URL = "./data/hq_history.json";
  var DEF_SETTINGS = { sort: "no" };
  var SORT_LABEL = { no: "번호순", await: "승인대기순", os: "OS순", ev: "기대수익순" };
  var SORT_CYCLE = ["no", "await", "os", "ev"];

  var state = {
    snap: null,
    hist: null,
    settings: { sort: DEF_SETTINGS.sort },
    triedFetch: false,
    lastFetchOk: false,
    fetchError: "",
    cacheInfo: { snapshot: null, history: null },
    cacheWarn: "",
    clearArmed: false,
    clearTimer: null,
    toastTimer: null
  };

  /* ── DOM helpers ─────────────────────────────────────── */
  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function svgEl(tag, attrs) {
    var e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    return e;
  }

  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function setChildren(node, list) {
    clear(node);
    (list || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  /* ── 포맷 helpers ────────────────────────────────────── */
  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  function fmtN(v) { return Math.round(num(v)).toLocaleString("ko-KR"); }

  function fmtWon(v) { return "₩" + fmtN(v); }

  function fmtCompact(v) {
    var n = num(v), a = Math.abs(n), s = n < 0 ? "-" : "";
    if (a >= 1e12) return s + (a / 1e12).toFixed(1) + "조";
    if (a >= 1e8) return s + (a / 1e8).toFixed(1) + "억";
    if (a >= 1e4) return s + (a / 1e4).toFixed(1) + "만";
    return fmtN(n);
  }

  function fmtBytes(b) {
    var n = num(b);
    if (n >= 1048576) return (n / 1048576).toFixed(2) + "MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + "KB";
    return n + "B";
  }

  var KST_FMT = null;
  try {
    KST_FMT = new Intl.DateTimeFormat("ko-KR", {
      timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false, hourCycle: "h23"
    });
  } catch (e) { KST_FMT = null; }

  function fmtTime(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    if (KST_FMT && KST_FMT.formatToParts) {
      var p = {};
      KST_FMT.formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
      if (p.year && p.month && p.day && p.hour && p.minute) {
        return p.year + "-" + p.month + "-" + p.day + " " + p.hour + ":" + p.minute;
      }
    }
    if (KST_FMT) return KST_FMT.format(d);
    return d.toLocaleString();
  }

  function fmtDay(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return iso.slice(5, 10);
  }

  function ageMin(iso) {
    var t = Date.parse(iso || "");
    if (isNaN(t)) return 99999;
    return (Date.now() - t) / 60000;
  }

  function fmtAgo(m) {
    if (m < 1) return "방금 전";
    if (m < 60) return Math.round(m) + "분 전";
    if (m < 1440) return Math.round(m / 60) + "시간 전";
    return Math.round(m / 1440) + "일 전";
  }

  function stamp() {
    var d = new Date(), p = function (x) { return (x < 10 ? "0" : "") + x; };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
  }

  function chip(label, value, cls) {
    var c = el("span", "chip" + (cls ? " " + cls : ""));
    c.appendChild(el("span", "muted", label));
    c.appendChild(el("b", null, value));
    return c;
  }

  function kv(label, value) {
    var c = el("span", "kv");
    c.appendChild(el("span", null, label + " "));
    c.appendChild(el("b", null, value));
    return c;
  }

  /* ── 저장소: deflate-raw + base64 압축 ───────────────── */
  function blobSize(s) { return new Blob([s]).size; }

  function bytesToB64(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function canCompress() {
    return typeof CompressionStream !== "undefined" && typeof DecompressionStream !== "undefined";
  }

  // 반환: Promise<{stored, mode, rawBytes, encBytes}>
  function enc(value) {
    var json = JSON.stringify(value);
    var rawBytes = blobSize(json);
    if (canCompress()) {
      try {
        var cstream = new Blob([json]).stream().pipeThrough(new CompressionStream("deflate-raw"));
        return new Response(cstream).arrayBuffer()
          .then(function (buf) {
            var b64 = bytesToB64(new Uint8Array(buf));
            var stored = "z1:" + b64;
            return { stored: stored, mode: "deflate-raw", rawBytes: rawBytes, encBytes: blobSize(stored) };
          })
          .catch(function () {
            var raw = "r1:" + json;
            return { stored: raw, mode: "plain", rawBytes: rawBytes, encBytes: rawBytes };
          });
      } catch (e) { /* fall through */ }
    }
    var plain = "r1:" + json;
    return Promise.resolve({ stored: plain, mode: "plain", rawBytes: rawBytes, encBytes: rawBytes });
  }

  function dec(stored) {
    if (typeof stored !== "string") return Promise.resolve(null);
    if (stored.indexOf("z1:") === 0) {
      if (typeof DecompressionStream === "undefined") return Promise.resolve(null);
      try {
        var bytes = b64ToBytes(stored.slice(3));
        var dstream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        return new Response(dstream).arrayBuffer()
          .then(function (buf) { return JSON.parse(new TextDecoder().decode(buf)); })
          .catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    }
    var raw = stored.indexOf("r1:") === 0 ? stored.slice(3) : stored;
    try { return Promise.resolve(JSON.parse(raw)); } catch (e) { return Promise.resolve(null); }
  }

  function lsKeys() {
    var out = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) out.push(k);
      }
    } catch (e) { /* storage unavailable */ }
    return out;
  }

  function lsTotalBytes() {
    var total = 0;
    lsKeys().forEach(function (k) {
      var v = "";
      try { v = localStorage.getItem(k) || ""; } catch (e) { /* ignore */ }
      total += blobSize(k) + blobSize(v);
    });
    return total;
  }

  function pruneHistoryCache() {
    try { localStorage.removeItem(LS.hist); } catch (e) { /* ignore */ }
  }

  // 반환: Promise<{ok, mode, rawBytes, encBytes, key}>
  function lsSet(key, obj) {
    return enc(obj).then(function (r) {
      r.key = key;
      r.ok = false;
      if (r.encBytes + blobSize(key) > HARD_LIMIT) {
        state.cacheWarn = "1MB 하드 가드 — 항목이 너무 커 저장 생략 (" + key + ")";
        return r;
      }
      var cur = lsTotalBytes();
      var oldSize = 0;
      try {
        var oldVal = localStorage.getItem(key);
        if (oldVal) oldSize = blobSize(key) + blobSize(oldVal);
      } catch (e) { /* ignore */ }
      var newSize = blobSize(key) + blobSize(r.stored);
      if (cur - oldSize + newSize > HARD_LIMIT) {
        // 1MB 가드: 오래된 이력 캐시부터 prune
        pruneHistoryCache();
      }
      try {
        localStorage.setItem(key, r.stored);
        r.ok = true;
      } catch (e1) {
        // QuotaExceededError 방어: 이력 캐시 prune 후 재시도
        pruneHistoryCache();
        try {
          localStorage.setItem(key, r.stored);
          r.ok = true;
        } catch (e2) {
          state.cacheWarn = "저장소 용량 초과 — 캐시를 저장하지 못해 메모리에만 표시 중";
          r.ok = false;
        }
      }
      return r;
    });
  }

  function lsGet(key) {
    var v = null;
    try { v = localStorage.getItem(key); } catch (e) { v = null; }
    return dec(v);
  }

  function lsRemoveAll() {
    lsKeys().forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) { /* ignore */ }
    });
  }

  /* ── 데이터 불러오기 (자기 정적 JSON 만) ─────────────── */
  function fetchJson(url) {
    return fetch(url + "?t=" + Date.now(), { cache: "no-store", credentials: "omit" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
  }

  function saveSnapshot(snap) {
    return lsSet(LS.snap, snap).then(function (r) {
      state.cacheInfo.snapshot = r;
      return lsSet(LS.upd, {
        at: new Date().toISOString(),
        snapshot_generated_at: snap.generated_at || null,
        day: snap.day || null,
        mode: r.mode,
        raw_bytes: r.rawBytes,
        enc_bytes: r.encBytes,
        key: LS.snap
      });
    });
  }

  function refresh(manual) {
    var btn = $("btnRefresh");
    if (manual && btn) { btn.disabled = true; btn.textContent = "↻ 불러오는 중…"; }

    var pS = fetchJson(SNAP_URL).then(function (j) {
      if (!j || typeof j !== "object" || !j.schema) throw new Error("bad snapshot");
      state.snap = j;
      state.lastFetchOk = true;
      state.fetchError = "";
      return saveSnapshot(j);
    }).catch(function (e) {
      state.lastFetchOk = false;
      state.fetchError = (e && e.message) || "fetch error";
    });

    var pH = fetchJson(HIST_URL).then(function (j) {
      if (!j || typeof j !== "object" || !Array.isArray(j.days)) throw new Error("bad history");
      state.hist = j;
      return lsSet(LS.hist, j).then(function (r) { state.cacheInfo.history = r; });
    }).catch(function () { /* 이력은 캐시 폴백 */ });

    return Promise.all([pS, pH]).then(function () {
      state.triedFetch = true;
      renderAll();
      if (manual && btn) { btn.disabled = false; btn.textContent = "↻ 새로고침"; }
      if (manual) toast(state.lastFetchOk ? "최신 스냅샷으로 갱신했습니다" : "불러오기 실패 — 로컬 캐시를 표시 중 (OFFLINE)");
    });
  }

  /* ── 배지 ────────────────────────────────────────────── */
  function renderBadge() {
    var badge = $("badge"), upd = $("updated");
    if (!badge) return;
    var cls = "wait", txt = "불러오는 중";
    if (!state.triedFetch && !state.snap) {
      cls = "wait"; txt = "불러오는 중";
    } else if (!state.snap) {
      cls = "off"; txt = "OFFLINE · 데이터 없음";
    } else if (!state.lastFetchOk && state.triedFetch) {
      cls = "off"; txt = "OFFLINE · 로컬 캐시";
    } else {
      var m = ageMin(state.snap.generated_at);
      if (state.snap.stale) { cls = "stale"; txt = "STALE · 원천 일부 지연 · " + fmtAgo(m); }
      else if (m <= 20) { cls = "live"; txt = "LIVE · " + fmtAgo(m); }
      else if (m <= 45) { cls = "sync"; txt = "SYNC · " + fmtAgo(m); }
      else { cls = "stale"; txt = "STALE · " + fmtAgo(m); }
    }
    badge.className = "badge " + cls;
    badge.textContent = txt;
    if (upd) {
      upd.textContent = state.snap
        ? "스냅샷 " + fmtTime(state.snap.generated_at) + " KST · 60초 자동 재조회"
        : "스냅샷 대기";
    }
  }

  /* ── 배너 ────────────────────────────────────────────── */
  function renderBanners() {
    var box = clear($("banners"));
    var list = [];
    var snap = state.snap;
    if (state.cacheWarn) list.push(["warn", "⚠ " + state.cacheWarn]);
    if (!snap) return;
    if (snap.stale && (snap.stale_sources || []).length) {
      list.push(["warn", "⚠ 원천 일부 실패: " + snap.stale_sources.join(", ") + " — 직전 스냅샷 값을 유지 중 (stale: true)"]);
    }
    if (state.triedFetch && !state.lastFetchOk) {
      list.push(["bad", "⚠ 정적 데이터 불러오기 실패 (" + state.fetchError + ") — 이 기기에 저장된 로컬 캐시(hq2.*)를 표시 중입니다."]);
    }
    var echoes = snap.echoes || [];
    var down = echoes.filter(function (e) { return !e.ok; });
    if (down.length) {
      list.push(["bad", "⚠ 에코 응답 없음: " + down.map(function (e) { return "에코 " + e.no + "호"; }).join(", ")]);
    }
    list.forEach(function (x) { box.appendChild(el("div", "banner " + x[0], x[1])); });
  }

  /* ── KPI 타일 ────────────────────────────────────────── */
  function renderKpi() {
    var box = clear($("kpi"));
    var snap = state.snap;
    if (!snap) { box.appendChild(el("div", "empty", "스냅샷을 불러오는 중입니다…")); return; }
    var c = snap.centers || {}, st = c.summary || {};
    var rev = (snap.revenue || {}).kpi || {};
    var fl = (snap.fleet || {}).summary || {};
    var cp = (snap.coupang || {}).kpi || {};
    var echoes = snap.echoes || [];
    var up = echoes.filter(function (e) { return e.ok; }).length;
    var total = echoes.length || 10;

    var tiles = [
      ["📥 승인 대기", fmtN(st.awaiting_approval), "엘리트 " + fmtN(st.elite) + " · 기회 " + fmtN(st.opportunities) + " · 승인 " + fmtN(st.approved), num(st.awaiting_approval) > 0 ? "warn" : "ok"],
      ["🏭 10센터 KPI", (num(st.centers) || (c.items || []).length) + "개 센터", "발굴 " + fmtN(st.discovered) + " · 큐 " + fmtN(st.queued) + " · 반려 " + fmtN(st.rejected), "info"],
      ["💰 실매출 (실측)", fmtWon(rev.actual_revenue), "입금확인 " + fmtN(rev.revenue_confirmed) + "건 · 오늘 " + fmtWon(rev.today_revenue), num(rev.actual_revenue) > 0 ? "ok" : ""],
      ["📈 EV 기대합계 (예상)", fmtCompact(rev.ev_total), "예상치 · 실매출 아님 · 킬스위치 " + ((snap.revenue || {}).kill_switch || {}).state, "info"],
      ["🌊 에코 가동", up + "/" + total, "에코 1~10호 healthz 직접 조회", up === total ? "ok" : "bad"],
      ["📤 오늘 발행", fmtN(fl.today_published) + " / " + fmtN(fl.today_safe_cap), "잔여 " + fmtN(fl.today_remaining) + " · 누적 " + fmtN(fl.total_published_unique), "info"],
      ["👁 누적 조회", fmtN(fl.traffic_views), "클릭 " + fmtN(fl.actual_clicks) + " · 주문 " + fmtN(fl.actual_orders) + " · 순매출 " + fmtWon(fl.net_revenue_krw), ""],
      ["🛒 쿠팡 v2", fmtN(cp.generated_contents) + " 콘텐츠", "발행 " + fmtN(cp.published_live) + " · 클릭 " + fmtN(cp.coupang_clicks) + " · 주문 " + fmtN(cp.orders), "info"]
    ];

    tiles.forEach(function (t) {
      var k = el("div", "kpi");
      k.appendChild(el("div", "kpi-label", t[0]));
      k.appendChild(el("div", "kpi-value" + (t[3] ? " " + t[3] : ""), t[1]));
      k.appendChild(el("div", "kpi-sub", t[2]));
      box.appendChild(k);
    });
  }

  /* ── Revenue OS ──────────────────────────────────────── */
  function renderRevenue() {
    var snap = state.snap;
    var wrap = clear($("revChannels")), topWrap = clear($("revTop")), sumWrap = clear($("revSummary"));
    var at = $("revAt");
    var rev = (snap && snap.revenue) || {};
    if (at) at.textContent = rev.at ? "기준 " + fmtTime(rev.at) + " KST · build " + (rev.build || "—") : "";
    if (!snap || !rev.kpi) return;
    var k = rev.kpi;
    sumWrap.appendChild(chip("실매출", fmtWon(k.actual_revenue), num(k.actual_revenue) > 0 ? "ok" : ""));
    sumWrap.appendChild(chip("EV 기대합계", fmtWon(k.ev_total), "info"));
    sumWrap.appendChild(chip("발굴", fmtN(k.discovered)));
    sumWrap.appendChild(chip("채점", fmtN(k.scored)));
    sumWrap.appendChild(chip("제출", fmtN(k.submitted)));
    sumWrap.appendChild(chip("대기", fmtN(k.waiting)));
    sumWrap.appendChild(chip("실행", fmtN(k.executed)));
    sumWrap.appendChild(chip("킬스위치", String((rev.kill_switch || {}).state || "—"), ((rev.kill_switch || {}).triggered) ? "bad" : "ok"));
    var g = rev.guardrails || {};
    if (g.cost_zero !== undefined) sumWrap.appendChild(chip("비용 0원 가드", g.cost_zero ? "ON" : "OFF", g.cost_zero ? "ok" : "warn"));

    // 채널 표
    var chs = rev.channels || [];
    if (chs.length) {
      var tb = el("tbody");
      chs.forEach(function (c) {
        var tr = el("tr");
        tr.appendChild(el("td", null, String(c.key || "")));
        tr.appendChild(el("td", null, String(c.name || c.short || "")));
        var tdSt = el("td"); tdSt.appendChild(el("span", "pill " + (c.status === "CONNECTED" ? "ok" : (c.status === "PENDING_TOKEN" ? "warn" : "info")), String(c.status || "—"))); tr.appendChild(tdSt);
        tr.appendChild(el("td", null, String(c.recommendation || "—")));
        tr.appendChild(el("td", "num", fmtWon(c.actual_revenue)));
        tr.appendChild(el("td", "num", fmtWon(c.actual_cost)));
        tr.appendChild(el("td", "num", fmtN(c.opportunities)));
        tr.appendChild(el("td", "num", fmtN(c.clicks) + " / " + fmtN(c.conversions) + " / " + fmtN(c.orders)));
        tr.appendChild(el("td", "hide-sm", String(c.note || c.desc || "")));
        tb.appendChild(tr);
      });
      var table = el("table");
      var thead = el("thead");
      var htr = el("tr");
      [["채널", ""], ["이름", ""], ["상태", ""], ["권고", ""], ["실매출", "num"], ["실비용", "num"], ["후보", "num"], ["클릭/전환/주문", "num"], ["비고", ""]].forEach(function (h) {
        var th = el("th", h[1], h[0]); htr.appendChild(th);
      });
      thead.appendChild(htr); table.appendChild(thead); table.appendChild(tb);
      wrap.appendChild(table);
    } else {
      wrap.appendChild(el("div", "empty", "채널 정보 없음"));
    }

    // 상위 기회
    var tops = rev.top || [];
    if (tops.length) {
      var tb2 = el("tbody");
      tops.forEach(function (t) {
        var tr = el("tr");
        tr.appendChild(el("td", null, String(t.title || t.id || "—")));
        tr.appendChild(el("td", null, String(t.decision || t.status || "—")));
        tr.appendChild(el("td", "num", fmtN(t.total_score)));
        tr.appendChild(el("td", "num", fmtCompact(t.expected_revenue)));
        tr.appendChild(el("td", "num", fmtCompact(t.expected_profit)));
        tr.appendChild(el("td", "num", t.days_left === undefined || t.days_left === null ? "—" : "D-" + t.days_left));
        tb2.appendChild(tr);
      });
      var table2 = el("table");
      var thead2 = el("thead");
      var htr2 = el("tr");
      [["상위 기회 (Revenue OS top)", ""], ["판정", ""], ["점수", "num"], ["예상수익", "num"], ["예상순익", "num"], ["마감", "num"]].forEach(function (h) { htr2.appendChild(el("th", h[1], h[0])); });
      thead2.appendChild(htr2); table2.appendChild(thead2); table2.appendChild(tb2);
      topWrap.appendChild(table2);
    }
  }

  /* ── 10센터 KPI ──────────────────────────────────────── */
  function sortedCenters() {
    var items = ((state.snap || {}).centers || {}).items || [];
    var arr = items.slice();
    var mode = state.settings.sort || "no";
    arr.sort(function (a, b) {
      var sa = a.stats || {}, sb = b.stats || {};
      if (mode === "await") return num(sb.awaiting_approval) - num(sa.awaiting_approval) || num(a.no) - num(b.no);
      if (mode === "os") return num(sb.top_os) - num(sa.top_os) || num(a.no) - num(b.no);
      if (mode === "ev") return num(sb.expected_revenue) - num(sa.expected_revenue) || num(a.no) - num(b.no);
      return num(a.no) - num(b.no);
    });
    return arr;
  }

  function osBar(os) {
    var svg = svgEl("svg", { viewBox: "0 0 100 8", preserveAspectRatio: "none", class: "os-svg", role: "img" });
    svg.appendChild(svgEl("rect", { x: "0", y: "0", width: "100", height: "8", rx: "4", fill: "#26325a" }));
    var w = Math.max(0, Math.min(100, num(os)));
    var color = w >= 70 ? "#ff5d6c" : w >= 60 ? "#ffb547" : "#35d07f";
    svg.appendChild(svgEl("rect", { x: "0", y: "0", width: String(w), height: "8", rx: "4", fill: color }));
    return svg;
  }

  function renderCenters() {
    var box = clear($("centers"));
    var snap = state.snap;
    var meta = $("centersMeta");
    if (!snap) return;
    var c = snap.centers || {};
    if (meta) meta.textContent = c.at ? "기준 " + fmtTime(c.at) + " KST" : "";
    var items = sortedCenters();
    if (!items.length) { box.appendChild(el("div", "empty", "센터 데이터 없음")); return; }

    items.forEach(function (it) {
      var s = it.stats || {};
      var card = el("div", "center-card" + (num(s.awaiting_approval) > 0 ? " has-await" : ""));
      var head = el("div", "cc-head");
      head.appendChild(el("span", "no", "C" + String(it.no || "")));
      head.appendChild(el("span", null, (it.emoji || "") + " " + String(it.name || "")));
      card.appendChild(head);
      card.appendChild(el("div", "cc-sub", String(it.short || "") + " · 담당 " + String(it.assigned_app || "—") + " · " + String(it.echo_name || ("에코 " + (it.echo_hub || "?") + "호"))));

      var stats = el("div", "cc-stats");
      [
        ["승인대기", num(s.awaiting_approval), num(s.awaiting_approval) > 0 ? "warn" : ""],
        ["큐", num(s.queued), ""],
        ["발굴/기회", num(it.opp_count !== undefined ? it.opp_count : s.discovered), ""],
        ["엘리트", num(s.elite), "ok"]
      ].forEach(function (x) {
        var st = el("div", "cc-stat");
        st.appendChild(el("div", "v" + (x[2] ? " " + x[2] : ""), fmtN(x[1])));
        st.appendChild(el("div", "k", x[0]));
        stats.appendChild(st);
      });
      card.appendChild(stats);

      var money = el("div", "cc-money");
      var m1 = el("span"); m1.appendChild(el("span", null, "실매출 ")); m1.appendChild(el("b", null, fmtWon(s.actual_revenue))); money.appendChild(m1);
      var m2 = el("span"); m2.appendChild(el("span", null, "기대 ")); m2.appendChild(el("b", null, fmtCompact(s.expected_revenue) + "원")); money.appendChild(m2);
      var m3 = el("span"); m3.appendChild(el("span", null, "발행 ")); m3.appendChild(el("b", null, fmtN(s.approved))); money.appendChild(m3);
      card.appendChild(money);

      var os = el("div", "os-row");
      os.appendChild(el("span", null, "OS " + num(s.top_os).toFixed(1)));
      var track = el("div", "os-track");
      track.appendChild(osBar(s.top_os));
      os.appendChild(track);
      card.appendChild(os);

      var tops = it.top || [];
      if (tops.length) {
        var ul = el("ul", "cc-top");
        tops.forEach(function (o) {
          var li = el("li", null, String(o.title || o.id || ""));
          var sc = el("span", "score", " ★" + num(o.gate_score).toFixed(0));
          li.appendChild(sc);
          ul.appendChild(li);
        });
        card.appendChild(ul);
      }
      box.appendChild(card);
    });
  }

  /* ── 승인 대기 ───────────────────────────────────────── */
  function renderInbox() {
    var box = clear($("inbox"));
    var snap = state.snap;
    var cnt = $("inboxCount");
    if (!snap) return;
    var items = snap.inbox || [];
    var total = ((snap.centers || {}).summary || {}).awaiting_approval;
    if (cnt) cnt.textContent = "표시 " + items.length + "건 · 전체 대기 " + fmtN(total) + "건";
    if (!items.length) { box.appendChild(el("div", "empty", "승인 대기 항목이 없습니다.")); return; }

    items.forEach(function (o) {
      var it = el("div", "item");
      it.appendChild(el("div", "cno", "C" + String(o.center || "?") + (o.elite ? " ★" : "")));
      var mid = el("div");
      mid.appendChild(el("div", "title", String(o.title || o.id || "—")));
      var metaParts = [];
      if (o.gate_label) metaParts.push(o.gate_label + " (" + num(o.gate_score).toFixed(0) + "점)");
      if (o.organizer) metaParts.push(o.organizer);
      if (o.deadline) metaParts.push("마감 " + fmtDay(o.deadline));
      mid.appendChild(el("div", "meta", metaParts.join(" · ") || String(o.id || "")));
      it.appendChild(mid);
      var right = el("div", "right");
      right.appendChild(el("b", null, "예상 " + fmtCompact(o.expected_revenue) + "원"));
      right.appendChild(el("div", "meta", "순익 " + fmtCompact(o.expected_profit) + "원"));
      it.appendChild(right);
      box.appendChild(it);
    });
  }

  /* ── 에코 1~10호 ─────────────────────────────────────── */
  function renderEchoes() {
    var box = clear($("echoes"));
    var sumBox = clear($("fleetSummary"));
    var sumTxt = $("echoSummary");
    var snap = state.snap;
    if (!snap) return;
    var echoes = snap.echoes || [];
    var up = echoes.filter(function (e) { return e.ok; }).length;
    if (sumTxt) sumTxt.textContent = up + "/" + (echoes.length || 10) + " 가동 · Cloudflare /healthz 직접 조회값";

    echoes.forEach(function (e) {
      var a = el("a", "echo " + (e.ok ? "ok" : "down"));
      if (e.url) { a.href = e.url; a.target = "_blank"; a.rel = "noopener"; }
      a.appendChild(el("div", "en", String(e.name || ("에코 " + e.no + "호"))));
      a.appendChild(el("div", "ed", "HTTP " + String(e.http || 0) + " · " + fmtN(e.ms) + "ms"));
      a.appendChild(el("div", "eb", "호출 " + fmtN(e.day_calls) + "/" + fmtCompact(e.day_cap)));
      a.appendChild(el("div", "ec" + (e.ok ? "" : " bad"), e.ok ? "● LIVE" : "● DOWN"));
      box.appendChild(a);
    });

    var fl = (snap.fleet || {}).summary || {};
    if (fl.echoes !== undefined) {
      sumBox.appendChild(chip("오늘 발행", fmtN(fl.today_published) + " / " + fmtN(fl.today_safe_cap), "info"));
      sumBox.appendChild(chip("잔여", fmtN(fl.today_remaining)));
      sumBox.appendChild(chip("누적 발행(고유)", fmtN(fl.total_published_unique)));
      sumBox.appendChild(chip("조회", fmtN(fl.traffic_views)));
      sumBox.appendChild(chip("클릭", fmtN(fl.actual_clicks)));
      sumBox.appendChild(chip("주문", fmtN(fl.actual_orders)));
      sumBox.appendChild(chip("순매출", fmtWon(fl.net_revenue_krw)));
      sumBox.appendChild(chip("인증 LIVE", fmtN(fl.auth_live) + " / " + fmtN(fl.echoes), "ok"));
      sumBox.appendChild(chip("가동중", fmtN(fl.warming_up)));
      sumBox.appendChild(chip("입금확인", fmtN(fl.revenue_confirmed) + "건", num(fl.revenue_confirmed) > 0 ? "ok" : ""));
      sumBox.appendChild(chip("판매처 게이트", String(fl.storefront_gate_code || "—")));
    }
  }

  /* ── 보드 요약 (fleet + coupang) ─────────────────────── */
  function renderBoards() {
    var snap = state.snap;
    if (!snap) return;
    var f = snap.fleet || {};
    var cp = snap.coupang || {};
    var fAt = $("fleetBoardAt"), cAt = $("coupangAt");
    if (fAt) fAt.textContent = f.generated_at ? "기준 " + fmtTime(f.generated_at) + " KST" : "";
    if (cAt) cAt.textContent = cp.generated_at ? "기준 " + fmtTime(cp.generated_at) + " KST" : "";

    var fBox = clear($("fleetBoard"));
    var fEchoes = f.echoes || [];
    if (fEchoes.length) {
      var tb = el("tbody");
      fEchoes.forEach(function (e) {
        var tr = el("tr");
        tr.appendChild(el("td", null, String(e.echo_name || ("에코 " + e.echo_no + "호"))));
        tr.appendChild(el("td", null, String(e.center_name || "—")));
        tr.appendChild(el("td", "hide-sm", String(e.assigned_app || "—")));
        tr.appendChild(el("td", null, String(e.primary_short || "—")));
        tr.appendChild(el("td", "num", fmtN(e.today_published) + "/" + fmtN(e.daily_safe_cap)));
        tr.appendChild(el("td", "num", fmtN(e.total_published)));
        tr.appendChild(el("td", "hide-sm", String(e.mode_label || e.active_mode || "—")));
        var td = el("td"); td.appendChild(el("span", "pill " + (e.gate_status === "LIVE" || e.gate_status === "OPEN" ? "ok" : "warn"), String(e.gate_status || "—"))); tr.appendChild(td);
        tb.appendChild(tr);
      });
      var table = el("table"), thead = el("thead"), htr = el("tr");
      [["에코", ""], ["센터", ""], ["담당 앱", "hide-sm"], ["주임무", ""], ["오늘/상한", "num"], ["누적", "num"], ["모드", "hide-sm"], ["게이트", ""]].forEach(function (h) { htr.appendChild(el("th", h[1], h[0])); });
      thead.appendChild(htr); table.appendChild(thead); table.appendChild(tb);
      fBox.appendChild(table);
    } else {
      fBox.appendChild(el("div", "empty", "함대 보드 없음"));
    }

    var cSum = clear($("coupangSummary"));
    var k = cp.kpi || {};
    cSum.appendChild(chip("콘텐츠", fmtN(k.generated_contents) + " (QA " + fmtN(k.passed_qa) + ")"));
    cSum.appendChild(chip("발행 LIVE", fmtN(k.published_live), num(k.published_live) > 0 ? "ok" : ""));
    cSum.appendChild(chip("렌더 큐", fmtN(k.render_queued)));
    cSum.appendChild(chip("노출/검색", fmtN(k.views) + " / " + fmtN(k.number_searches)));
    cSum.appendChild(chip("허브 방문", fmtN(k.hub_visits)));
    cSum.appendChild(chip("링크 클릭", fmtN(k.link_clicks)));
    cSum.appendChild(chip("쿠팡 클릭", fmtN(k.coupang_clicks)));
    cSum.appendChild(chip("주문", fmtN(k.orders)));
    cSum.appendChild(chip("커미션", fmtWon(k.commission_krw), num(k.commission_krw) > 0 ? "ok" : ""));
    cSum.appendChild(chip("승자 판정", String((cp.winners || {}).status || "—")));

    var cBox = clear($("coupangBoard"));
    var prods = cp.top_products || [];
    if (prods.length) {
      var tb2 = el("tbody");
      prods.forEach(function (p) {
        var tr = el("tr");
        tr.appendChild(el("td", "num", "#" + fmtN(p.popularity_rank)));
        tr.appendChild(el("td", null, String(p.title || "—")));
        tr.appendChild(el("td", "hide-sm", String(p.category_label || "")));
        tr.appendChild(el("td", "num", fmtWon(p.price)));
        tr.appendChild(el("td", "num", fmtN(p.discount_pct) + "%"));
        tr.appendChild(el("td", "num", num(p.popularity_score).toFixed(1)));
        tr.appendChild(el("td", "num", num(p.revenue_score).toFixed(1)));
        tb2.appendChild(tr);
      });
      var table2 = el("table"), thead2 = el("thead"), htr2 = el("tr");
      [["#", "num"], ["상품 (추정 인기순)", ""], ["분류", "hide-sm"], ["가격", "num"], ["할인", "num"], ["인기", "num"], ["수익", "num"]].forEach(function (h) { htr2.appendChild(el("th", h[1], h[0])); });
      thead2.appendChild(htr2); table2.appendChild(thead2); table2.appendChild(tb2);
      cBox.appendChild(table2);
    } else {
      cBox.appendChild(el("div", "empty", "쿠팡 v2 보드 없음"));
    }
  }

  /* ── 이력 추이 ───────────────────────────────────────── */
  function sparkline(values) {
    var W = 240, H = 44, P = 4;
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, preserveAspectRatio: "none", class: "spark", role: "img" });
    if (!values.length) return svg;
    var min = Math.min.apply(null, values), max = Math.max.apply(null, values);
    var span = max - min;
    var pts = values.map(function (v, i) {
      var x = values.length === 1 ? W / 2 : P + (i * (W - 2 * P)) / (values.length - 1);
      var y = span === 0 ? H / 2 : P + (1 - (v - min) / span) * (H - 2 * P);
      return x.toFixed(1) + "," + y.toFixed(1);
    });
    if (values.length > 1) {
      svg.appendChild(svgEl("polyline", { points: pts.join(" "), fill: "none", stroke: "#7c8cff", "stroke-width": "2", "stroke-linejoin": "round", "stroke-linecap": "round", "vector-effect": "non-scaling-stroke" }));
    }
    var last = pts[pts.length - 1].split(",");
    svg.appendChild(svgEl("circle", { cx: last[0], cy: last[1], r: "3", fill: "#5aa9ff" }));
    return svg;
  }

  function renderHistory() {
    var charts = clear($("histCharts"));
    var tableBox = clear($("histTable"));
    var meta = $("histMeta");
    var h = state.hist;
    if (!h || !Array.isArray(h.days)) { tableBox.appendChild(el("div", "empty", "이력 데이터 없음")); return; }
    var days = h.days || [], months = h.months || [];
    if (meta) meta.textContent = "일별 " + days.length + "일 보존" + (months.length ? " · 월별 롤업 " + months.length + "개월" : "") + (h.updated_at ? " · 갱신 " + fmtTime(h.updated_at) + " KST" : "");

    var recent = days.slice(-30);
    var metrics = [
      ["w", "승인 대기", fmtN],
      ["o", "기회", fmtN],
      ["pub", "오늘 발행", fmtN],
      ["v", "누적 조회", fmtN],
      ["tr", "오늘 실매출", fmtWon]
    ];
    metrics.forEach(function (m) {
      var vals = recent.map(function (d) { return num(d[m[0]]); });
      var box = el("div", "chart");
      var head = el("div", "ct");
      head.appendChild(el("span", null, m[1]));
      head.appendChild(el("span", null, "최근 " + vals.length + "일"));
      box.appendChild(head);
      box.appendChild(el("div", "cv", vals.length ? m[2](vals[vals.length - 1]) : "—"));
      box.appendChild(sparkline(vals));
      var rng = el("div", "cr");
      rng.appendChild(el("span", null, "최소 " + (vals.length ? m[2](Math.min.apply(null, vals)) : "—")));
      rng.appendChild(el("span", null, "최대 " + (vals.length ? m[2](Math.max.apply(null, vals)) : "—")));
      box.appendChild(rng);
      charts.appendChild(box);
    });

    var show = days.slice(-14).reverse();
    var tb = el("tbody");
    show.forEach(function (d) {
      var tr = el("tr");
      tr.appendChild(el("td", null, String(d.d || "")));
      tr.appendChild(el("td", "num", fmtN(d.w)));
      tr.appendChild(el("td", "num", fmtN(d.o)));
      tr.appendChild(el("td", "num", fmtN(d.e)));
      tr.appendChild(el("td", "num", fmtN(d.eu) + "/" + fmtN(d.et)));
      tr.appendChild(el("td", "num", fmtN(d.pub)));
      tr.appendChild(el("td", "num", fmtN(d.tp)));
      tr.appendChild(el("td", "num", fmtN(d.v)));
      tr.appendChild(el("td", "num", fmtWon(d.rev)));
      tr.appendChild(el("td", "num", fmtWon(d.tr)));
      tb.appendChild(tr);
    });
    var table = el("table"), thead = el("thead"), htr = el("tr");
    [["날짜", ""], ["승인대기", "num"], ["기회", "num"], ["엘리트", "num"], ["에코 up", "num"], ["오늘발행", "num"], ["누적발행", "num"], ["조회", "num"], ["실매출", "num"], ["오늘매출", "num"]].forEach(function (x) { htr.appendChild(el("th", x[1], x[0])); });
    thead.appendChild(htr); table.appendChild(thead); table.appendChild(tb);
    tableBox.appendChild(table);

    if (months.length) {
      var mtb = el("tbody");
      months.forEach(function (m) {
        var tr = el("tr");
        tr.appendChild(el("td", null, String(m.m || "")));
        tr.appendChild(el("td", "num", fmtN(m.n)));
        tr.appendChild(el("td", null, String(m.from || "") + " ~ " + String(m.to || "")));
        tr.appendChild(el("td", "num", fmtN((m.sum || {}).pub)));
        tr.appendChild(el("td", "num", fmtWon((m.sum || {}).rev)));
        tr.appendChild(el("td", "num", fmtN((m.last || {}).tp)));
        mtb.appendChild(tr);
      });
      var mt = el("table"), mh = el("thead"), mhr = el("tr");
      [["월별 롤업(YYYY-MM)", ""], ["일수", "num"], ["기간", ""], ["발행 합", "num"], ["실매출 합", "num"], ["월말 누적발행", "num"]].forEach(function (x) { mhr.appendChild(el("th", x[1], x[0])); });
      mh.appendChild(mhr); mt.appendChild(mh); mt.appendChild(mtb);
      tableBox.appendChild(el("h3", null, "월별 롤업 (365일 초과분 · 원본은 git 이력)"));
      tableBox.appendChild(mt);
    }
  }

  /* ── 캐시 정보 ───────────────────────────────────────── */
  function renderCacheInfo() {
    var box = clear($("cacheInfo"));
    var ci = state.cacheInfo || {};
    var keys = [LS.snap, LS.hist, LS.set, LS.upd];
    keys.forEach(function (k) {
      var v = null;
      try { v = localStorage.getItem(k); } catch (e) { v = null; }
      if (v === null) { box.appendChild(kv(k, "없음")); return; }
      var mode = v.indexOf("z1:") === 0 ? "deflate-raw" : (v.indexOf("r1:") === 0 ? "plain" : "raw");
      box.appendChild(kv(k, fmtBytes(blobSize(v)) + " · " + mode));
    });
    if (ci.snapshot && ci.snapshot.rawBytes) {
      var r = ci.snapshot;
      var ratio = r.rawBytes ? Math.max(0, Math.round((1 - r.encBytes / r.rawBytes) * 100)) : 0;
      box.appendChild(kv("스냅샷 압축", fmtBytes(r.rawBytes) + " → " + fmtBytes(r.encBytes) + " (" + ratio + "% 절감 · " + r.mode + ")"));
    }
    if (ci.history && ci.history.rawBytes) {
      var hh = ci.history;
      var ratio2 = hh.rawBytes ? Math.max(0, Math.round((1 - hh.encBytes / hh.rawBytes) * 100)) : 0;
      box.appendChild(kv("이력 압축", fmtBytes(hh.rawBytes) + " → " + fmtBytes(hh.encBytes) + " (" + ratio2 + "% 절감 · " + hh.mode + ")"));
    }
    var total = lsTotalBytes();
    box.appendChild(kv("hq2.* 합계", fmtBytes(total) + " / 1MB 가드 (" + ((total / HARD_LIMIT) * 100).toFixed(2) + "%)"));
  }

  function renderSortButton() {
    var b = $("btnSort");
    if (b) b.textContent = "정렬: " + (SORT_LABEL[state.settings.sort] || SORT_LABEL.no);
  }

  function renderAll() {
    renderBadge();
    renderBanners();
    renderKpi();
    renderRevenue();
    renderCenters();
    renderInbox();
    renderEchoes();
    renderBoards();
    renderHistory();
    renderCacheInfo();
    renderSortButton();
  }

  /* ── 토스트 ──────────────────────────────────────────── */
  function toast(msg) {
    var t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { t.hidden = true; }, 3200);
  }

  /* ── 백업·복원·초기화 ────────────────────────────────── */
  function doBackup() {
    var payload = {
      app: "captain-hq-engine",
      version: 1,
      exported_at: new Date().toISOString(),
      keys: [LS.snap, LS.hist, LS.set, LS.upd],
      snapshot: state.snap,
      history: state.hist,
      settings: state.settings
    };
    var blob = new Blob([JSON.stringify(payload, null, 1)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "hq-backup-" + stamp() + ".json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    toast("JSON 백업 파일을 내려받았습니다");
  }

  function doRestore(file) {
    var rd = new FileReader();
    rd.onload = function () {
      var j = null;
      try { j = JSON.parse(String(rd.result)); } catch (e) { j = null; }
      if (!j || typeof j !== "object") { toast("복원 실패 — 올바른 백업 JSON 이 아닙니다"); return; }
      var hasSnap = !!(j.snapshot && typeof j.snapshot === "object" && j.snapshot.schema);
      var hasHist = !!(j.history && typeof j.history === "object" && Array.isArray(j.history.days));
      var hasSet = !!(j.settings && typeof j.settings === "object");
      if (!hasSnap && !hasHist && !hasSet) { toast("복원 실패 — 복원할 항목이 없습니다"); return; }
      var chain = Promise.resolve();
      var did = [];
      if (hasSnap) {
        state.snap = j.snapshot;
        chain = chain.then(function () { return saveSnapshot(j.snapshot).then(function () { did.push("스냅샷"); }); });
      }
      if (hasHist) {
        state.hist = j.history;
        chain = chain.then(function () {
          return lsSet(LS.hist, j.history).then(function (r) { state.cacheInfo.history = r; did.push("이력"); });
        });
      }
      if (hasSet) {
        state.settings = { sort: SORT_LABEL[j.settings.sort] ? j.settings.sort : "no" };
        chain = chain.then(function () { return lsSet(LS.set, state.settings).then(function () { did.push("설정"); }); });
      }
      chain.then(function () {
        renderAll();
        toast("복원 완료: " + did.join(" · "));
      }).catch(function () { toast("복원 실패 — 저장 중 오류"); });
    };
    rd.onerror = function () { toast("복원 실패 — 파일을 읽지 못했습니다"); };
    rd.readAsText(file);
  }

  function armClear() {
    var btn = $("btnClear");
    state.clearArmed = true;
    btn.textContent = "⚠ 한 번 더 누르면 hq2.* 삭제";
    btn.classList.add("armed");
    state.clearTimer = setTimeout(function () {
      state.clearArmed = false;
      btn.textContent = "🗑 캐시 초기화";
      btn.classList.remove("armed");
    }, 5000);
  }

  function doClear() {
    var btn = $("btnClear");
    if (state.clearTimer) clearTimeout(state.clearTimer);
    state.clearArmed = false;
    btn.textContent = "🗑 캐시 초기화";
    btn.classList.remove("armed");
    lsRemoveAll();
    state.snap = null;
    state.hist = null;
    state.settings = { sort: DEF_SETTINGS.sort };
    state.cacheInfo = { snapshot: null, history: null };
    state.cacheWarn = "";
    toast("hq2.* 캐시를 모두 지웠습니다 — 정적 데이터를 다시 불러옵니다");
    refresh(false);
  }

  /* ── 이벤트 연결 ─────────────────────────────────────── */
  function bind() {
    $("btnRefresh").addEventListener("click", function () { refresh(true); });

    $("btnSort").addEventListener("click", function () {
      var i = SORT_CYCLE.indexOf(state.settings.sort);
      state.settings.sort = SORT_CYCLE[(i + 1) % SORT_CYCLE.length];
      lsSet(LS.set, state.settings).then(function () { renderSortButton(); renderCenters(); });
    });

    $("btnBackup").addEventListener("click", doBackup);

    $("btnRestore").addEventListener("click", function () { $("restoreFile").click(); });
    $("restoreFile").addEventListener("change", function (ev) {
      var f = ev.target.files && ev.target.files[0];
      if (f) doRestore(f);
      ev.target.value = "";
    });

    $("btnClear").addEventListener("click", function () {
      if (!state.clearArmed) armClear();
      else doClear();
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) refresh(false);
    });
  }

  /* ── 부팅 ────────────────────────────────────────────── */
  function boot() {
    bind();
    renderBadge();
    Promise.all([lsGet(LS.set), lsGet(LS.snap), lsGet(LS.hist)]).then(function (arr) {
      if (arr[0] && typeof arr[0] === "object" && SORT_LABEL[arr[0].sort]) state.settings = { sort: arr[0].sort };
      if (arr[1] && typeof arr[1] === "object") state.snap = arr[1];
      if (arr[2] && typeof arr[2] === "object") state.hist = arr[2];
      renderAll();
      return refresh(false);
    }).catch(function () {
      return refresh(false);
    });

    setInterval(function () {
      renderBadge();
      if (!document.hidden) refresh(false);
    }, REFRESH_MS);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
