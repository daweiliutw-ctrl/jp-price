"""UNIQLO / GU 台日比價抓取程式（Python 3.12，只用標準函式庫）。

用法：
    python scraper/scrape.py          # 逐一處理所有品牌
    python scraper/scrape.py gu       # 只跑單一品牌

某品牌失敗時保留該品牌上一次的資料檔，其他品牌照常更新，最後以非零結束碼回報。
"""
import json
import math
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

# 品牌設定表：兩品牌路徑、請求格式、回傳欄位相同，只換網域。
BRANDS = {
    "uniqlo": {"name": "UNIQLO", "site": "https://www.uniqlo.com", "twApi": "https://d.uniqlo.com"},
    "gu": {"name": "GU", "site": "https://www.gu-global.com", "twApi": "https://d.gu-global.com"},
}

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "docs" / "data"
CACHE_DIR = ROOT / "scraper" / "cache"

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")
PAGE_PAUSE = 0.5        # 每頁之間停頓秒數
DETAIL_WORKERS = 6      # 詳情請求並行上限
RETRIES = 3
MIN_COVERAGE = 0.95     # 實抓筆數 / 官網宣告總數 的下限
MIN_VS_PREVIOUS = 0.5   # 筆數相對上一次資料檔的下限（防半殘資料覆寫）
MAX_DETAIL_FAIL = 0.05  # 詳情抓取失敗比例上限

CODE_RE = re.compile(r"(?<!\d)\d{6}(?!\d)")
NAME_CODE_RE = re.compile(r"[\s/]*(?<!\d)\d{6}(?!\d)")
JP_GENDER = {"WOMEN": "女裝", "MEN": "男裝", "KIDS": "童裝", "BABY": "新生兒/嬰幼兒", "UNISEX": "男女適穿",
             "ユニセックス": "男女適穿", "男女兼用": "男女適穿"}


def log(msg):
    print(msg, flush=True)


def http_json(url, body=None, headers=None):
    """GET（body 為 None）或 POST JSON；失敗重試 RETRIES 次後拋出。"""
    h = {"User-Agent": UA, "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    last = None
    for attempt in range(RETRIES):
        try:
            with urlopen(Request(url, data=data, headers=h), timeout=30) as r:
                return json.load(r)
        except HTTPError as e:
            last = e
            if e.code in (400, 401, 403, 404):  # 重試也不會好的錯誤，直接放棄
                break
        except Exception as e:  # noqa: BLE001 — 其餘網路／解析錯誤都重試
            last = e
        if attempt < RETRIES - 1:
            time.sleep(1 + 2 * attempt)
    raise RuntimeError(f"請求失敗：{url} → {last!r}")


# ---------- 抓取 ----------

def fetch_jp_list(brand, flag=None):
    """日本商品清單；回傳 {(productId, priceGroup): item}。flag 為 discount / limitedOffer 時只取該標記。

    同一 productId 可能有多個 priceGroup（部分顏色降價時官網拆成兩筆），所以用兩者當 key。
    """
    items, offset = {}, 0
    while True:
        url = (f"{brand['site']}/jp/api/commerce/v5/ja/products"
               f"?path=%2C%2C%2C&offset={offset}&limit=100&httpFailure=true")
        if flag:
            url += f"&flagCodes={flag}"
        d = http_json(url)
        if d.get("status") != "ok":
            raise RuntimeError(f"日本清單回傳非 ok：{str(d)[:200]}")
        res = d["result"]
        for it in res["items"]:
            items.setdefault((it["productId"], it["priceGroup"]), it)
        total = res["pagination"]["total"]
        offset += 100
        if offset >= total or not res["items"]:
            break
        time.sleep(PAGE_PAUSE)
    if len(items) < total * MIN_COVERAGE:
        raise RuntimeError(f"日本清單{'（' + flag + '）' if flag else ''}不完整：{len(items)}/{total}")
    return items


def jp_price(it):
    prices = it.get("prices") or {}
    return (prices.get("promo") or {}).get("value") or (prices.get("base") or {}).get("value")


def merge_price_groups(rows):
    """同一 productId 的多個 priceGroup 併成一筆：取「顏色數最多」那組為代表（同數取較高價，
    避免高估日本便宜幅度），另記全部價格組的最低價與最高價。

    回傳 {productId: (item, minPrice, maxPrice)}；全無價格的商品不收。
    """
    groups = {}
    for (pid, _), it in rows.items():
        if jp_price(it) is not None:
            groups.setdefault(pid, []).append(it)
    return {
        pid: (max(g, key=lambda i: (len(i.get("colors") or []), jp_price(i))),
              min(jp_price(i) for i in g), max(jp_price(i) for i in g))
        for pid, g in groups.items()
    }


def fetch_tw_list(brand):
    """台灣商品清單；回傳 {productCode: item}。"""
    items, page, total = {}, 1, None
    while True:
        d = http_json(
            f"{brand['twApi']}/tw/p/search/products/by-description",
            body={"description": "", "pageInfo": {"page": page, "pageSize": 200},
                  "rank": "overall", "belongTo": "pc"},
            headers={"Origin": brand["site"]},
        )
        if not d.get("success") or not d.get("resp"):
            raise RuntimeError(f"台灣清單回傳失敗：{str(d)[:200]}")
        res = d["resp"][0]
        total = res["productSum"]
        for p in res["productList"]:
            items.setdefault(p["productCode"], p)
        if page >= math.ceil(total / 200) or not res["productList"]:
            break
        page += 1
        time.sleep(PAGE_PAUSE)
    if len(items) < total * MIN_COVERAGE:
        raise RuntimeError(f"台灣清單不完整：{len(items)}/{total}")
    return items


def fetch_l1ids(brand, key, jp_items):
    """補抓快取沒有的日本商品詳情 l1Ids；回傳（快取, 失敗的 productId 清單）。"""
    path = CACHE_DIR / f"l1ids-{key}.json"
    cache = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    todo = [it for pid, it in jp_items.items() if pid not in cache]

    def one(it):
        url = (f"{brand['site']}/jp/api/commerce/v5/ja/products/{it['productId']}"
               f"/price-groups/{it['priceGroup']}/details?includeModelSize=false&httpFailure=true")
        try:
            d = http_json(url)
            if d.get("status") != "ok":
                raise RuntimeError(str(d)[:120])
            return it["productId"], [str(x) for x in d["result"].get("l1Ids") or []], None
        except Exception as e:  # noqa: BLE001
            return it["productId"], None, e

    failed = []
    if todo:
        log(f"  詳情：需補抓 {len(todo)} 筆（快取已有 {len(jp_items) - len(todo)} 筆）")
        with ThreadPoolExecutor(DETAIL_WORKERS) as ex:
            for n, (pid, ids, err) in enumerate(ex.map(one, todo), 1):
                if n % 300 == 0:
                    log(f"  詳情進度 {n}/{len(todo)}")
                if err is None:
                    cache[pid] = ids
                else:
                    failed.append(pid)
                    log(f"  [警告] 詳情失敗 {pid}：{err}")
        # 成功的部分先存檔，下次不必重抓
        write_json(path, cache, compact=True)
        if len(failed) > len(jp_items) * MAX_DETAIL_FAIL:
            raise RuntimeError(f"詳情失敗 {len(failed)} 筆，超過上限 {MAX_DETAIL_FAIL:.0%}")
    return cache, failed


def fetch_rate():
    d = http_json("https://open.er-api.com/v6/latest/JPY")
    rate = (d.get("rates") or {}).get("TWD")
    if d.get("result") != "success" or not isinstance(rate, (int, float)) or rate <= 0:
        raise RuntimeError(f"匯率回傳異常：{str(d)[:200]}")
    updated = d.get("time_last_update_unix")
    return {
        "JPY_TWD": rate,
        "source": "open.er-api.com",
        "updatedAt": datetime.fromtimestamp(updated, timezone.utc).isoformat(timespec="seconds") if updated else None,
    }


# ---------- 轉換與配對（純函式，test_match.py 有測） ----------

def tw_codes(p):
    """台灣商品編號集合：主編號在前，其後為 styleText 與 name 中出現的 6 碼數字。"""
    codes = [str(p["code"])]
    for text in list(p.get("styleText") or []) + [p.get("name") or ""]:
        for c in CODE_RE.findall(text or ""):
            if c not in codes:
                codes.append(c)
    return codes


def jp_codes(item, l1ids):
    """日本商品編號集合：自己的 l1Id 在前，其後為詳情回傳的 l1Ids。"""
    codes = [str(item["l1Id"])] if item.get("l1Id") else []
    for c in l1ids or []:
        if c not in codes:
            codes.append(c)
    return codes


def build_index(jp_list):
    """jp_list: [(productId, codes)]。回傳 (own, alt)：own 以 l1Id 為 key，alt 以其他編號為 key。"""
    own, alt = {}, {}
    for pid, codes in jp_list:
        if codes:
            own.setdefault(codes[0], pid)
    for pid, codes in jp_list:
        for c in codes[1:]:
            alt.setdefault(c, pid)
    return own, alt


def match(codes, own, alt):
    """先比台灣主編號、再比其他編號；日本 l1Id 優先於 l1Ids。回傳 productId 或 None。"""
    for group in (codes[:1], codes[1:]):
        for index in (own, alt):
            for c in group:
                if c in index:
                    return index[c]
    return None


def clean_tw_name(name):
    return NAME_CODE_RE.sub("", name or "").strip(" /")


def tw_record(brand, p):
    price, origin = p.get("minPrice"), p.get("originPrice")
    identity = set(p.get("identity") or []) | {p.get("label")}
    sale = None
    if origin and price and origin > price:
        if "time_doptimal" in identity:
            end = p.get("timeLimitedEnd")
            sale = {"type": "limited",
                    "until": datetime.fromtimestamp(end / 1000, timezone.utc).isoformat(timespec="seconds") if end else None}
        else:
            sale = {"type": "discount", "until": None}
    else:
        origin = None
    cats = []
    for c in p.get("levelOne") or []:
        if c.get("name") and c["name"] not in cats:
            cats.append(c["name"])
    return {
        "code": str(p["code"]),
        "name": clean_tw_name(p.get("name")),
        "gender": p.get("gender"),
        "category": cats,
        "tw": {
            "price": price,
            "maxPrice": p.get("maxPrice"),
            "origin": origin,
            "sale": sale,
            "url": f"{brand['site']}/tw/zh_TW/product-detail.html?productCode={p['productCode']}",
            "img": f"{brand['site']}/tw{p['mainPic']}" if p.get("mainPic") else None,
        },
    }


def jp_record(brand, it, min_price, max_price, codes, limited_ids, discount_ids):
    main = (it.get("images") or {}).get("main") or {}
    img = (main.get(it.get("representativeColorDisplayCode")) or next(iter(main.values()), {})).get("image")
    pid = it["productId"]
    key = (pid, it["priceGroup"])
    sale = {"type": "limited"} if key in limited_ids else {"type": "discount"} if key in discount_ids else None
    return {
        "id": pid,
        "codes": codes,
        "name": it.get("name"),
        "price": jp_price(it),
        "minPrice": min_price,
        "maxPrice": max_price,
        "sale": sale,
        "url": f"{brand['site']}/jp/ja/products/{pid}/{it['priceGroup']}",
        "img": img,
    }


# ---------- 單一品牌流程 ----------

def write_json(path, obj, compact=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    kw = {"separators": (",", ":")} if compact else {"indent": 1}
    tmp.write_text(json.dumps(obj, ensure_ascii=False, sort_keys=compact, **kw), encoding="utf-8")
    os.replace(tmp, path)  # 原子替換：寫到一半失敗不會毀掉舊檔


def run_brand(key, rate):
    brand = BRANDS[key]
    log(f"[{key}] 抓日本清單…")
    jp_rows = fetch_jp_list(brand)
    jp_merged = merge_price_groups(jp_rows)
    jp_items = {pid: v[0] for pid, v in jp_merged.items()}
    if len(jp_items) < len({pid for pid, _ in jp_rows}) * MIN_COVERAGE:
        raise RuntimeError(f"日本商品無價格者過多：{len(jp_items)}/{len({pid for pid, _ in jp_rows})}")
    limited_ids = set(fetch_jp_list(brand, "limitedOffer"))
    discount_ids = set(fetch_jp_list(brand, "discount"))
    log(f"[{key}] 日本 {len(jp_items)} 款／{len(jp_rows)} 筆價格組（期間限定 {len(limited_ids)}、降價 {len(discount_ids)}）；抓台灣清單…")
    tw_items = fetch_tw_list(brand)
    log(f"[{key}] 台灣 {len(tw_items)} 筆；抓日本詳情 l1Ids…")
    cache, failed = fetch_l1ids(brand, key, jp_items)

    jp_recs = {}
    for pid, (it, min_price, max_price) in jp_merged.items():
        jp_recs[pid] = (it, jp_record(brand, it, min_price, max_price, jp_codes(it, cache.get(pid)),
                                      limited_ids, discount_ids))
    own, alt = build_index([(pid, rec["codes"]) for pid, (_, rec) in jp_recs.items()])

    products, matched_jp = [], set()
    for p in tw_items.values():
        pid = match(tw_codes(p), own, alt)
        if pid is None:
            continue
        rec = tw_record(brand, p)
        if rec["tw"]["price"] is None:
            log(f"  [警告] 台灣商品無價格，略過：{rec['code']}")
            continue
        rec["jp"] = jp_recs[pid][1]
        products.append(rec)
        matched_jp.add(pid)

    jp_only = [
        {"code": (rec["codes"] or [pid])[0], "name": rec["name"],
         "gender": JP_GENDER.get(it.get("genderName"), it.get("genderName")), "jp": rec}
        for pid, (it, rec) in jp_recs.items() if pid not in matched_jp
    ]

    out = {
        "brand": key,
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "rate": rate,
        "stats": {"tw": len(tw_items), "jp": len(jp_items), "jpPriceGroups": len(jp_rows), "matched": len(products),
                  "jpOnly": len(jp_only), "detailFailed": len(failed)},
        "products": products,
        "jpOnly": jp_only,
    }

    # 防呆：筆數異常就不覆寫舊檔
    path = DATA_DIR / f"{key}.json"
    if not products:
        raise RuntimeError("配對結果為 0 筆")
    if path.exists():
        prev = json.loads(path.read_text(encoding="utf-8")).get("stats", {})
        for k in ("tw", "jp", "matched"):
            if prev.get(k) and out["stats"][k] < prev[k] * MIN_VS_PREVIOUS:
                raise RuntimeError(f"{k} 筆數 {out['stats'][k]} 低於上次 {prev[k]} 的 {MIN_VS_PREVIOUS:.0%}，疑似抓取不完整")
    write_json(path, out)
    log(f"[{key}] 完成 → {path.relative_to(ROOT)}　stats={json.dumps(out['stats'])}")


def main(argv):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")  # Windows 主控台預設 cp950 印不出日文
    keys = argv or list(BRANDS)
    unknown = [k for k in keys if k not in BRANDS]
    if unknown:
        log(f"未知品牌：{unknown}；可用：{list(BRANDS)}")
        return 2
    try:
        rate = fetch_rate()
    except Exception as e:  # noqa: BLE001
        log(f"[失敗] 匯率抓取失敗，全部品牌保留舊資料檔：{e}")
        return 1
    log(f"匯率 JPY→TWD = {rate['JPY_TWD']}（{rate['source']}，{rate['updatedAt']}）")
    failed = []
    for key in keys:
        try:
            run_brand(key, rate)
        except Exception as e:  # noqa: BLE001 — 單一品牌失敗不影響其他品牌
            failed.append(key)
            log(f"[失敗] {key}：{e}（保留上一次的資料檔）")
    if failed:
        log(f"結果：失敗品牌 {failed}")
        return 1
    log("結果：全部成功")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
