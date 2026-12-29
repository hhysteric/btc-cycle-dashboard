#!/usr/bin/env python3
"""生成 Block Horizon 数据文件（官方数据，guest 可读）：

1. data/blockhorizon_index.csv —— Cycle Index（官方值 + 本地复算对照）。
   数据源：charts.blockhorizon.io 的公开 Supabase bundle 接口（guest 可读）。
   https://<project>.supabase.co/functions/v1/bundle_handler/serve?resolution=downsampled_v2
   bundle 为 176 个指标的数组，每个 series[0].pd 是 {d:[步长天数], n:点数, v:[值],
   t0:起始毫秒时间戳} 的紧凑编码：日期 = t0 + cumsum(d)*86400000，即周频（d=7）。
   官方 Cycle Index = floor(mean(6 个子指标) + 0.5)，0-100 整数（已对 776/776 验证）。
   本地复算 local_index = floor(mean(4 个子指标) + 0.5)：本地只有 TopPrice / Delta /
   MVRV-Z / NUPL 四个子指标的数据，缺 LTH-MVRV、LTS-NUPL 两个长持者子指标，
   故仅为 4/6 的近似对照，偏差可见。子指标 → 0-100 的线性区间为反推所得
   （0.65 / 1-5 / 0-5 / -0.25-0.8），与官方子指标中位偏差 3-13。

2. data/blockhorizon_signals.csv —— Signal Timeline 热力图数据。
   数据源：Supabase REST 表 signal_metric_info / signal_metric_history
   （公开可见度 public 的 16 个指标，官方 normalized_value 0-100）。
   采样与官方 /signals 页「All history」一致：从最新日期往回每 30 天一个点，
   起点 2012-01-01。cycle_index 列取官方周频序列在对应日期的最近值。

3. data/blockhorizon_signals_daily.csv —— 同一格式，保留 16 个公开指标的官方逐日值。
   从 2012-01-01 开始；cycle_index 沿用对应日期当时可用的最新周频值。
   日常更新回查最近两周。设置 BH_REFRESH_SIGNAL_HISTORY=1 可重建全部日线。
   BH_CATCH_UP=true 时，仅在最近两周有已结束的 UTC 日缺数据时补跑。

用法:
    python scripts/make_blockhorizon_index.py            # 优先读本地 bh-bundle.json
    BH_REFRESH=1 python scripts/make_blockhorizon_index.py  # 强制重新下载 bundle
    python scripts/make_blockhorizon_index.py --daily-signals-only  # 只更新日线文件

下载走 BH_PROXY（默认试 http://127.0.0.1:7897 再直连）。bundle 原始 JSON 约 4.9MB，
只作临时输入，不提交进仓库。
"""
import argparse
import bisect
import csv
import datetime
import json
import math
import os
import sys
import tempfile
import urllib.parse
import urllib.request

sys.stdout.reconfigure(encoding="utf-8")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "data")
BUNDLE_PATH = os.path.join(ROOT, "bh-bundle.json")
SUPABASE = "https://zbvrubdalcojapjygbcz.supabase.co"
PUBLISHABLE_KEY = "sb_publishable_RYSDy8FrvWsClNWT9WWg8A_Mb9eCdp9"
BUNDLE_URL = (
    f"{SUPABASE}/functions/v1/"
    "bundle_handler/serve?resolution=downsampled_v2"
)

# Signal Timeline 的 16 个公开指标：chart_id -> CSV 列名（短名，charts.js 里映射显示名）
SIGNAL_METRICS = {
    14: "realized_price",
    29: "utxos_in_profit",
    36: "thermocap_ratio",
    63: "supply_in_profit",
    115: "rp_sts",
    116: "rp_lts",
    120: "nupl",
    133: "mvrv",
    135: "mvrv_sts",
    136: "mvrv_lts",
    141: "balanced_price",
    143: "top_price",
    144: "delta_price",
    145: "mvrv_z",
    146: "nupl_sts",
    147: "nupl_lts",
}
SIGNAL_FIELDS = ["Datetime", "cycle_index", *SIGNAL_METRICS.values()]
SIGNAL_START = "2012-01-01"
PROXY = os.environ.get("BH_PROXY", "http://127.0.0.1:7897")

INDEX_SLUGS = [
    ("blockhorizon-index", "cycle_index"),
    ("top-price-index", "top_index"),
    ("delta-price-index", "delta_index"),
    ("nupl-index", "nupl_index"),
    ("mvrv-z-score-index", "mvrv_z_index"),
    ("lth-mvrv-index", "lth_mvrv_index"),
    ("lts-nupl-index", "lts_nupl_index"),
]


def load_bundle():
    if not os.environ.get("BH_REFRESH") and os.path.exists(BUNDLE_PATH):
        with open(BUNDLE_PATH, encoding="utf-8") as f:
            return json.load(f)
    last_err = None
    for proxies in ({"http": PROXY, "https": PROXY}, None):
        try:
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler(proxies or {})
            )
            with opener.open(BUNDLE_URL, timeout=60) as r:
                data = json.load(r)
            with open(BUNDLE_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f)
            return data
        except Exception as e:  # 直连失败时退回另一种方式
            last_err = e
    raise SystemExit(f"bundle 下载失败（直连与代理 {PROXY} 均不通）：{last_err}")


def decode(bundle, slug):
    """解出 slug 的周频序列，返回 {YYYY-MM-DD: value}。"""
    item = next(i for i in bundle if i.get("slug") == slug)
    pd = item["series"][0]["pd"]
    out, t = {}, pd["t0"]
    for step, v in zip(pd["d"], pd["v"]):
        day = datetime.datetime.fromtimestamp(t / 1000, datetime.UTC).strftime("%Y-%m-%d")
        if v is not None:
            out[day] = v
        t += step * 86400000
    return out


# ===== 本地复算：从 data/*.csv 重建 4 个子指标 =====
def rescale(v, lo, hi):
    if v <= lo:
        return 0
    if v >= hi:
        return 100
    return (v - lo) / (hi - lo) * 100


def load_local_subindexes():
    """返回 {day: [top, delta, nupl, z]}（本地日线，升序）。"""
    px = {}
    with open(os.path.join(DATA_DIR, "btc_historical.csv"), encoding="utf-8-sig") as f:
        for row in csv.DictReader(f, delimiter=";"):
            day = row["timeClose"][:10]
            try:
                px[day] = (
                    float(row["close"]),
                    float(row["marketCap"]),
                    float(row["circulatingSupply"]),
                )
            except (ValueError, KeyError):
                pass
    mvrv, nupl = {}, {}
    for name, target in (("mvrv.csv", mvrv), ("nupl.csv", nupl)):
        with open(os.path.join(DATA_DIR, name), encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                try:
                    target[row["Datetime"][:10]] = float(row[list(row)[1]])
                except (ValueError, KeyError, IndexError):
                    pass
    days = sorted(d for d in set(px) & set(mvrv) & set(nupl) if d >= "2012-01-01")
    run, n = 0.0, 0
    mcap = [px[d][1] for d in days]
    out = {}
    for i, d in enumerate(days):
        price, mcapv, supply = px[d]
        run += mcapv
        n += 1
        avg = run / n  # 历史均值市值（expanding mean）
        rcap = mcapv / mvrv[d]  # 实现市值 = 市值 / MVRV
        top = 35 * avg / supply if supply else 0
        delta = (rcap - avg) / supply if supply else 0
        seg = mcap[: i + 1]
        mu = sum(seg) / len(seg)
        sd = math.sqrt(sum((x - mu) ** 2 for x in seg) / len(seg)) if len(seg) > 1 else 0
        z = (mcapv - rcap) / sd if sd else 0
        out[d] = [
            rescale(price / top if top > 0 else 0, 0, 0.65),
            rescale(price / delta if delta > 0 else 1e9, 1, 5),
            rescale(nupl[d], -0.25, 0.8),
            rescale(z, 0, 5),
        ]
    return out


def main():
    bundle = load_bundle()
    official = {field: decode(bundle, slug) for slug, field in INDEX_SLUGS}
    days = sorted(set().union(*[set(s) for s in official.values()]))
    local = load_local_subindexes()
    fields = [f for _, f in INDEX_SLUGS]
    with open(
        os.path.join(DATA_DIR, "blockhorizon_index.csv"), "w", newline="", encoding="utf-8"
    ) as f:
        w = csv.writer(f)
        w.writerow(["Datetime", "local_index"] + fields)
        for day in days:
            r = {k: official[k].get(day, "") for k in fields}
            lv = local.get(day)
            # local_index：官方取整法（floor(mean+0.5)）作用于本地 4/6 子指标
            r["local_index"] = int(sum(lv) / len(lv) + 0.5) if lv else ""
            w.writerow(
                [day, r["local_index"]] + [r[k] for k in fields]
            )
    n_local = sum(1 for d in days if d in local)
    print(f"wrote {len(days)} rows {days[0]} -> {days[-1]} (local recompute {n_local})")
    return official


# ===== Signal Timeline（官方 16 指标归一化值） =====
def supabase_get(path, params):
    """GET Supabase REST，自动分页（每页 1000 行）。"""
    rows = []
    offset = 0
    while True:
        q = dict(params, limit=params.get("limit", "1000"), offset=str(offset))
        url = f"{SUPABASE}/rest/v1/{path}?{urllib.parse.urlencode(q)}"
        req = urllib.request.Request(url, headers={
            "apikey": PUBLISHABLE_KEY,
            "Authorization": f"Bearer {PUBLISHABLE_KEY}",
        })
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=60) as r:
                page = json.load(r)
        except Exception:
            # 直连失败时退回本机代理
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler({"http": PROXY, "https": PROXY})
            )
            with opener.open(req, timeout=60) as r:
                page = json.load(r)
        rows.extend(page)
        if "limit" in params or len(page) < 1000:
            return rows
        offset += 1000


def add_days(day, n):
    d = datetime.date.fromisoformat(day) + datetime.timedelta(days=n)
    return d.isoformat()


def month_grid(end_day, start_day=SIGNAL_START, step=30):
    """与官方 Native 一致：从最新日往回每 step 天取一个点，返回升序。"""
    out, d = [], end_day
    while d >= start_day:
        out.append(d)
        d = add_days(d, -step)
    return list(reversed(out))


def signal_csv_rows(dates, by_day, official_cycle):
    # 日线与 30 天采样都使用当时已公布的周频 Cycle Index。
    cycle_days = sorted(official_cycle)
    yield SIGNAL_FIELDS
    for day in dates:
        i = bisect.bisect_right(cycle_days, day) - 1
        cycle = official_cycle[cycle_days[i]] if i >= 0 else ""
        row = by_day.get(day, {})
        yield [day, cycle, *[row.get(chart_id, "") for chart_id in SIGNAL_METRICS]]


def write_signals_csv(official_cycle):
    latest = supabase_get(
        "signal_metric_history", {"select": "date", "order": "date.desc", "limit": "1"}
    )
    end_day = latest[0]["date"]
    dates = month_grid(end_day)
    ids = list(SIGNAL_METRICS)
    hist = supabase_get("signal_metric_history", {
        "select": "chart_id,date,normalized_value",
        "chart_id": f"in.({','.join(map(str, ids))})",
        "date": f"in.({','.join(dates)})",
        "order": "chart_id,date",
    })
    by_day = {}  # {date: {chart_id: value}}
    for r in hist:
        by_day.setdefault(r["date"], {})[r["chart_id"]] = r["normalized_value"]
    out_path = os.path.join(DATA_DIR, "blockhorizon_signals.csv")
    with open(out_path, "w", newline="", encoding="utf-8") as f:
        csv.writer(f).writerows(signal_csv_rows(dates, by_day, official_cycle))
    n_cells = sum(1 for r in hist)
    print(f"wrote {len(dates)} rows {dates[0]} -> {dates[-1]} "
          f"({n_cells} cells, {len(ids)} metrics)")


def valid_score(value):
    try:
        return 0 <= float(value) <= 100
    except (TypeError, ValueError):
        return False


def missing_signal_days(today):
    """检查前 14 个完整 UTC 日，零分也算有效记录。"""
    missing = {(today - datetime.timedelta(days=n)).isoformat() for n in range(1, 15)}
    path = os.path.join(DATA_DIR, "blockhorizon_signals_daily.csv")
    if not os.path.exists(path):
        return missing
    with open(path, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            day = row["Datetime"]
            if day in missing and all(valid_score(row.get(field)) for field in SIGNAL_FIELDS[1:]):
                missing.remove(day)
    return missing


def write_daily_signals_csv(official_cycle):
    out_path = os.path.join(DATA_DIR, "blockhorizon_signals_daily.csv")
    by_day = {}
    if os.path.exists(out_path) and not os.environ.get("BH_REFRESH_SIGNAL_HISTORY"):
        with open(out_path, newline="", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            if reader.fieldnames != SIGNAL_FIELDS:
                raise ValueError("日线文件列不匹配，请设置 BH_REFRESH_SIGNAL_HISTORY=1 重建。")
            for row in reader:
                by_day[row["Datetime"]] = {
                    chart_id: row[field] for chart_id, field in SIGNAL_METRICS.items()
                }

    chart_filter = f"in.({','.join(map(str, SIGNAL_METRICS))})"
    latest = supabase_get("signal_metric_history", {
        "select": "date", "chart_id": chart_filter, "order": "date.desc", "limit": "1",
    })
    if not latest:
        raise ValueError("未获取到官方 Signal Timeline 日线日期。")

    end_day = latest[0]["date"]
    start_day = SIGNAL_START
    if by_day:
        last_saved = max(by_day)
        if end_day < last_saved:
            raise ValueError("官方日线日期早于已保存的数据。")
        start_day = max(SIGNAL_START, add_days(last_saved, -14))

    hist = supabase_get("signal_metric_history", {
        "select": "chart_id,date,normalized_value",
        "chart_id": chart_filter,
        "and": f"(date.gte.{start_day},date.lte.{end_day})",
        "order": "date,chart_id",
    })
    if not hist or hist[-1]["date"] != end_day:
        raise ValueError("未获取到最新官方 Signal Timeline 日线记录。")
    for row in hist:
        if valid_score(row["normalized_value"]):
            by_day.setdefault(row["date"], {})[row["chart_id"]] = row["normalized_value"]

    dates = sorted(by_day)
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", dir=DATA_DIR, suffix=".tmp", newline="", encoding="utf-8", delete=False
        ) as f:
            temp_path = f.name
            csv.writer(f, lineterminator="\n").writerows(signal_csv_rows(dates, by_day, official_cycle))
        os.replace(temp_path, out_path)
    finally:
        if temp_path and os.path.exists(temp_path):
            os.unlink(temp_path)
    print(f"wrote {len(dates)} daily rows {dates[0]} -> {dates[-1]} (refreshed {len(hist)} cells)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--daily-signals-only", action="store_true", help="只更新 Signal Timeline 日线文件")
    args = parser.parse_args()
    today = datetime.datetime.now(datetime.UTC).date()
    if os.environ.get("BH_CATCH_UP") == "true" and not missing_signal_days(today):
        print("Block Horizon 日线已覆盖最近 14 个完整 UTC 日。")
        sys.exit(0)
    if args.daily_signals_only:
        cycle = decode(load_bundle(), "blockhorizon-index")
    else:
        cycle = main()["cycle_index"]
        write_signals_csv(cycle)
    write_daily_signals_csv(cycle)
    missing = missing_signal_days(today)
    if missing:
        print("::warning::Block Horizon 日线仍缺少完整评分：" + ", ".join(sorted(missing)))
