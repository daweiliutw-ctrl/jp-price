# UNIQLO／GU 台日比價（自用）規格書

版本：v0.5（2026-12-26）　狀態：已核准，實作中

v0.2 變更：納入 GU（品牌設定表、每品牌一個資料檔與快取檔、頁首切換品牌、收藏 key 加品牌前綴）；原「不做 GU」作廢。另依實測補記日本「價格組」的處理（第 3 節）。

## 1. 目標

自用的靜態網站，比較 UNIQLO 與 GU 的台灣官網與日本官網同一商品的價格。功能範圍以 ugmtw.github.io 為基準，另加三項：

1. 收藏可跨裝置同步。
2. 日本價格同時呈現含稅與免稅兩種情境（日圓、台幣換算、與台灣的價差），不用開關切換才看得到另一種。
3. 搜尋涵蓋日本官網登記的所有編號（解決「商品頁番号 491160 搜不到 E482992」的問題）。

不做：MUJI、價格歷史、手動配對、即時查詢官網。這些列為後續選項（第 10 節）。

## 2. 架構

全部放 GitHub，不使用其他主機。

| 元件 | 位置 | 說明 |
|---|---|---|
| 抓取程式 | 網站 repo `scraper/` | Python 3.12，只用標準函式庫 |
| 排程 | 網站 repo `.github/workflows/` | GitHub Actions 每日執行，結果 commit 回 repo |
| 網站 | 網站 repo `docs/` | 純 HTML/CSS/JS，無建置步驟，GitHub Pages 從 `main` 的 `/docs` 發布 |
| 收藏資料 | 另一個私人 repo 的 `favs.json` | 網頁透過 GitHub REST API 讀寫 |

兩個 repo：

- **網站 repo：公開。** GitHub Free 方案的 Pages 只支援公開 repo；若帳號是 GitHub Pro 可改私人。不論 repo 是否公開，Pages 網址本身任何人都能開。頁面加 `<meta name="robots" content="noindex">`。
- **收藏 repo：私人。** 只放 `favs.json`。

**品牌設定表**（抓取程式 `BRANDS`；抓取與配對邏輯兩品牌共用，只換網域）：

| key | 名稱 | 官網網域 | 台灣 API 網域 |
|---|---|---|---|
| `uniqlo` | UNIQLO | `https://www.uniqlo.com` | `https://d.uniqlo.com` |
| `gu` | GU | `https://www.gu-global.com` | `https://d.gu-global.com` |

程式碼全部重寫，不複製 ugmtw 的原始碼（該 repo 無授權檔）。端點與欄位名稱屬事實資訊，可參考。

## 3. 資料來源

下表以 UNIQLO 網域為例；GU 路徑、請求格式、回傳欄位相同，只換網域（2026-12-26 本機實測 GU 四個端點皆可用）。台灣 API 的 `Origin` 標頭用該品牌自己的官網網域。

| 來源 | 端點 | 查核狀態 |
|---|---|---|
| 日本商品清單 | `GET https://www.uniqlo.com/jp/api/commerce/v5/ja/products?path=%2C%2C%2C&offset={n}&limit=100&httpFailure=true` | 2026-12-26 實測可用 |
| 日本商品詳情 | `GET .../products/{productId}/price-groups/{priceGroup}/details?includeModelSize=false&httpFailure=true` | 2026-12-26 實測可用，回傳 `l1Ids` |
| 日本特價標記 | 清單端點加 `&flagCodes=discount`、`&flagCodes=limitedOffer` | 2026-12-26 實測可用 |
| 台灣商品清單 | `POST https://d.uniqlo.com/tw/p/search/products/by-description`，body：`{"description":"","pageInfo":{"page":n,"pageSize":200},"rank":"overall","belongTo":"pc"}`，需帶 `Origin: https://www.uniqlo.com` | 2026-12-26 實測可用 |
| 匯率 | `GET https://open.er-api.com/v6/latest/JPY` 取 `rates.TWD` | 2026-12-26 實測可用 |

重要欄位：

- 日本清單每筆：`productId`（如 `E482992-000`）、`l1Id`、`name`、`priceGroup`、`genderName`、`prices.base.value`、`prices.promo.value`、`images`。
- 日本售價取 `promo.value`，沒有才取 `base.value`。**日本標價為含稅價**（UNIQLO 自 2021-03-12 起全面含稅標示）。日本官網特價時不提供原價。
- **價格組（實測補記）**：日本清單中同一 `productId` 可能出現多筆、`priceGroup` 不同（部分顏色降價時官網拆成兩筆，GU 約 7%）。處理方式：同一 `productId` 併成一款，以**顏色數最多**的價格組為代表（售價、連結、圖片、特價標記都取該組；顏色數相同取較高價，避免高估日本便宜幅度），另記全部價格組的 `minPrice`、`maxPrice`。卡片在日本價格區塊下方標示「以多數顏色的價格計；部分色含稅 ¥X」。（v0.3 變更：原以最低價為代表，會讓只有單色出清的款式排在「日本便宜幅度」最前面。）`stats.jp` 為款數，`stats.jpPriceGroups` 為官網原始筆數（ugmtw 顯示的日本數字是後者）。
- 台灣特價判定：`originPrice > minPrice` 才算特價；`identity`／`label` 含 `time_doptimal` 為期間限定（附 `timeLimitedEnd`），其餘為降價。
- 台灣回傳 `resp[0].productList` 與 `resp[0].productSum`。每筆：`code`、`productCode`、`name`、`minPrice`、`maxPrice`、`originPrice`、`gender`、`identity`、`label`、`timeLimitedEnd`、`styleText`、`mainPic`、`levelOne`。

抓取禮節：每頁之間停 0.5 秒；詳情請求並行數上限 6；失敗重試 3 次。日本詳情的 `l1Ids` 以 productId 為 key 快取在 repo（每品牌一個檔：`scraper/cache/l1ids-{brand}.json`），只抓新出現的商品。

執行方式：`python scraper/scrape.py` 逐一處理所有品牌；`python scraper/scrape.py gu` 只跑單一品牌。

## 4. 配對邏輯

1. 每個日本商品的編號集合 = 自己的 `l1Id` ∪ 詳情回傳的 `l1Ids`。
2. 每個台灣商品的編號集合 = `code` ∪ `styleText` 與 `name` 中出現的 6 碼數字。
3. 台灣編號集合與某日本商品編號集合有交集即配對；先比台灣主編號，再比其他編號。日本商品自己的 `l1Id` 優先於 `l1Ids`。
4. 配不到台灣商品的日本商品，歸入「僅日本」。

已知限制：`l1Ids` 的用途無官方文件，不保證涵蓋台灣編號。實例：日本 E482992（`l1Ids` = 491160、482992）與台灣 488344 疑為同款但配不到。此類商品會落在「僅日本」。

## 5. 輸出資料檔 `docs/data/{brand}.json`

每品牌一個檔（`docs/data/uniqlo.json`、`docs/data/gu.json`），格式相同：

```
{
  "brand": "uniqlo" | "gu",
  "updatedAt": ISO 時間,
  "rate": { "JPY_TWD": 數值, "source": "open.er-api.com", "updatedAt": ISO 時間 },
  "stats": { "tw": n, "jp": n, "jpPriceGroups": n, "matched": n, "jpOnly": n, "detailFailed": n },
  "products": [ {
     "code": 台灣主編號, "name": 中文品名, "gender": ..., "category": [...],
     "tw": { "price", "maxPrice", "origin", "sale": {"type","until"}|null, "url", "img" },
     "jp": { "id", "codes": [所有日本編號], "name", "price", "minPrice", "maxPrice", "sale": {"type"}|null, "url", "img" }
  } ],
  "jpOnly": [ { "code", "name", "gender", "jp": { 同上 } } ]
}
```

與 ugmtw 的差異：`jp.codes` 保留所有日本編號，供搜尋使用。

某品牌抓取失敗時保留該品牌上一次的資料檔，不覆寫；其他品牌照常更新；workflow 標示失敗。失敗的定義含：清單實抓筆數不到官網宣告總數的 95%、筆數不到上一次的 50%、詳情失敗超過 5%、配對 0 筆、匯率抓取失敗（此時全部品牌保留舊檔）。

## 6. 網站功能

**品牌**

- 頁首切換品牌：UNIQLO（預設）、GU；記住上次選擇（存瀏覽器）。
- 搜尋、篩選、排序、收藏數都只針對目前品牌。
- 商品連結與圖片網址依品牌網域產生（抓取時寫入資料檔）。

**清單與卡片**

- 兩個檢視：台日比價（預設）、僅日本。
- 每張卡片顯示：圖片、中文品名、日文品名、台灣售價（有原價則顯示劃線原價與特價類型）、日本價格區塊。
- 日本價格區塊採「主副價格」（v0.5 變更；原三欄並列把幣別與含稅／免稅兩種分類混在同一排，價差又另放兩列，不好讀）：
  - 主角：主要比較基準的台幣換算價（放大）＋日圓價，下方一個醒目標籤「日本便宜／台灣便宜 NT$X（Y%）」。
  - 副行：另一個基準的日圓價、台幣換算價與價差，小字一行。
  - 含稅價：`jp.price`；免稅價：`jp.price ÷ 1.1` 四捨五入；台幣 = 日圓 × 匯率四捨五入；百分比分母為台灣售價。
- 主要比較基準預設為**免稅價**，可在「設定」切換為含稅價，存在該裝置瀏覽器。排序（日本／台灣便宜幅度）與「只看日本較便宜」都跟著主要比較基準。摘要列標示目前以哪個價格比較。
- 僅日本商品沒有台灣價，只顯示主、副兩行價格，不顯示價差標籤。
- 免稅門檻（同一店舖單日購物未稅滿 ¥5,000）不逐款判斷，只在「資訊」表格與「設定」的選項文字說明；單價低於門檻的商品，免稅價是「湊滿門檻時」的價格。
- 卡片連結到兩地官網商品頁。

**搜尋與篩選**

- 搜尋框比對：中文品名、日文品名、台灣編號、`jp.id`、`jp.codes` 全部編號。
- 搜尋預設同時查「台日比價」與「僅日本」，結果標示所屬類別。
- 篩選：性別、特價狀態（台灣特價／日本特價／皆無）、只看日本較便宜、只看收藏。
- 排序：日本便宜幅度、台灣便宜幅度、台灣價、日本價。

**匯率**

- 開頁時抓即時匯率；失敗則用資料檔內的匯率，並標示來源與時間。
- 可手動覆寫匯率（例如填入實際刷卡匯率），存在該裝置瀏覽器。

**其他**

- 頂部一行摘要（搜尋列下方）：符合款數、資料更新時間、目前匯率與種類（即時／資料檔／手動）。資料超過 2 天未更新、或即時匯率抓取失敗時以紅字標示。
- 點摘要的資料時間或頁首「資訊」按鈕，開啟完整表格：各項款數、匯率與來源、計算方式、版本。點摘要的匯率直接開「設定」的手動覆寫欄位。
- 頁尾只留免責聲明與版本號。（v0.4 變更：清單為無限捲動，原本放在頁尾的資訊實際上捲不到。）
- 響應式，手機可用。頁面不載入任何第三方腳本。

## 7. 收藏跨裝置同步

**儲存位置：** 私人 repo 的 `favs.json`，兩品牌共用同一個檔。

**格式：**

```
{ "version": 1,
  "items": { "<key>": { "t": 最後變更的毫秒時間戳, "on": true|false } } }
```

- key = `品牌|台灣編號|日本productId`；僅日本商品為 `品牌|jp|日本productId`。品牌為 `uniqlo` 或 `gu`。
- 取消收藏不刪除項目，改為 `on:false`（供跨裝置合併判斷）；超過 90 天的 `on:false` 項目於寫入時清除。

**讀寫方式（GitHub REST API，瀏覽器直接呼叫，官方支援任何來源的跨站請求）：**

- 讀：`GET /repos/{owner}/{repo}/contents/favs.json`，需 Contents 讀取權限。
- 寫：`PUT` 同一路徑，body 含 `message`、Base64 的 `content`、更新既有檔案時需帶 `sha`，需 Contents 寫入權限。

**同步流程：**

1. 開頁：讀遠端 → 與本機合併（同一 key 取 `t` 較新者）→ 顯示。
2. 點愛心：先更新本機與畫面，延遲 2 秒批次寫回遠端。
3. 寫入回傳 409（sha 過期，表示另一台裝置剛寫過）：重新讀取 → 合併 → 再寫一次；連續失敗 3 次則停止並顯示「同步失敗」，本機收藏不遺失。
4. 頁面回到前景時重新讀取一次。

**權杖：**

- 使用 fine-grained personal access token，只授權收藏 repo，權限只開 Contents: Read and write。
- 每台裝置首次使用時在設定面板貼上權杖、owner、repo 名稱，存在該裝置瀏覽器。
- 未設定權杖時，收藏功能降級為單機，其餘功能不受影響。
- 設定面板提供「清除此裝置的權杖」。
- 設定面板提供「產生設定連結」：在已設定的裝置產生一條含 owner、repo、權杖的連結，另一台裝置打開後經確認即存入設定。設定放在網址的 `#` 片段（不會送到伺服器），開頁後立即從網址列與瀏覽紀錄清除。連結等同權杖，只傳給自己。
- 權杖失效（401）時提示重新輸入，不重試。
- 所有來自資料檔的文字輸出前必須跳脫，避免頁面被注入後權杖外洩。

## 8. 排程

- 每日一次，建議 UTC 02:17（台灣時間 10:17），避開整點。
- 可手動觸發。
- `permissions: contents: write`；同一時間只跑一個。
- 只 commit `docs/data` 與快取檔；無變動不 commit。
- 排程一次跑所有品牌；部分品牌失敗時，成功品牌的資料仍 commit，workflow 最後標示失敗。

風險：GitHub Actions 機器在美國，UNIQLO 若封鎖資料中心 IP 會抓取失敗。備案為改在自己的電腦或主機執行抓取後 push，抓取程式需能在本機直接執行。

## 9. 驗收條件

1. 本機執行抓取程式成功產出資料檔；`stats.matched` 與 ugmtw 同日數字差距在 5% 內。
2. 搜尋 `491160` 與 `482992` 都能找到 ハイブリッドダウンパーカ。
3. 任一商品的含稅、免稅數字手算相符：免稅價 = 含稅價 ÷ 1.1，四捨五入到整數。
4. 裝置甲收藏一款，裝置乙開頁後 5 秒內出現；裝置乙取消後裝置甲重新開頁同步消失。
5. 兩台裝置幾乎同時各收藏不同商品，最終兩邊都有兩款。
6. 未設定權杖時頁面正常運作。
7. GitHub Actions 手動觸發成功並 commit 新資料。
8. 切換到 GU 後清單、搜尋、收藏正常。
9. GU 的 `stats.matched` 與 ugmtw.github.io 同日數字差距在 5% 內（參考：2026-12-25 為台灣 893、日本 1,271、配對 754）。
10. UNIQLO 與 GU 的收藏互不混淆。

## 10. 後續選項（本版不做）

- 手動配對：輸入台灣編號與日本編號強制配對，補配對失敗的款式。
- 品名相似度配對建議。
- 價格歷史。
- MUJI。

## 11. 需要你操作的一次性設定

1. 建立公開的網站 repo，Settings → Pages 設為 `main` 分支 `/docs`；Settings → Actions → Workflow permissions 選 Read and write。
2. 建立私人的收藏 repo。
3. 產生 fine-grained token：只選收藏 repo，權限 Contents: Read and write，設定到期日。
4. 每台裝置開頁後貼上權杖。
