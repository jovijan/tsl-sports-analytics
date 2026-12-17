# 運彩智析 · TSL Pro（五大球種國際盤即時賠率與滾動式預測網頁）

專注五大球種即時分析、串關規則計算與每日滾動調參的全端響應式（電腦版＋手機版 PWA）運彩分析系統，網頁賠率直接採用 **Bet365 / Unibet / DraftKings** 等國際主流莊家即時盤口。

## 一鍵免費部屬至 Render 雲端（取得永久 24 小時固定 HTTPS 網址）

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/jovijan/tsl-sports-analytics)

## 核心特色

- **嚴格限定五大球種**：籃球（NBA）、足球（歐洲五大聯賽）、棒球（MLB，休賽期自動顯示休兵狀態）、網球（ATP／WTA）、美國冰球（NHL），排除其餘一切球種。
- **國際主流莊家即時賠率直連**：已取消模擬台彩賠率換算，直接採用 **Bet365**（足球優先）、**Unibet (Kambi)**（NHL 冰球法定時間三向含和局與網球優先）與 **DraftKings**（NBA／美系賽事）即時開盤／現盤原始賠率計算勝率與期望值（EV）。
- **串關規則模擬單**：同場不可互串、單場／須串關檢核、最多 12 關、過關組合 $C(n,k)$ 複選、NT\$10 倍數與最低 NT\$100／最高 NT\$100,000 限額、最高派彩 NT\$2,000 萬與四捨五入至元。
- **各球種獨立五大權重因子引擎**：籃球、足球、棒球、網球、美國冰球各自維護獨立的五大因子權重（歷史數據、盤口變化、資金流動、國際盤賠率變化、賽前球員傷兵分析），依球種特性分別計算預測勝率與 EV 價差。
- **每日 00:00（台北時間）各球種個別滾動調參**：自動結算昨日賽果與各球種各因子單獨命中率，針對昨日有完賽之球種個別調整權重（無完賽／休賽球種自動維持原權重），並執行細部參考項目增減與今日賽事預測；每 12 小時（每日 00:00 與 12:00）自動同步最新賠率異動，亦可隨時手動點「立即同步賠率」。
- **電腦版＋手機版 PWA 雙介面**：手機版支援底部固定導覽列、橫向球種篩選列、懸浮串關單按鈕與滑出式抽屜，支援「加入主畫面」。

## 本機啟動方式

```bash
npm install
npm start
```

預設啟動於 `http://localhost:3000`。

## 免費 24 小時不休眠＋雲端永久存檔設定（Render Free 方案一）

為避免 Render 免費方案重啟時清空 `data/state.json`（賽前封存預測與各球種獨立權重），系統內建支援兩種 **免費雲端永久存檔**（擇一設定於 Render → **Environment** 環境變數即可）：

### 選項 A：Upstash Redis（免費、速度最快・推薦）
1. 至 https://console.upstash.com 免費建立一個 Redis 資料庫（Free 方案每月 50 萬次請求免費）。
2. 在 Render 服務的 **Environment** 新增兩個環境變數：
   - `UPSTASH_REDIS_REST_URL`：貼上 Upstash 的 REST URL
   - `UPSTASH_REDIS_REST_TOKEN`：貼上 Upstash 的 REST Token

### 選項 B：GitHub 私有 Gist（免另註冊帳號）
1. 至 https://gist.github.com 建立一個 **Secret Gist**，檔名填 `tsl-sports-analytics-state.json`，內容填 `{}`，複製網址尾端的 Gist ID。
2. 至 GitHub Settings → Developer settings → Personal access tokens 建立僅勾選 `gist` 權限的 Token。
3. 在 Render 服務的 **Environment** 新增兩個環境變數：
   - `GITHUB_GIST_ID`：貼上剛剛的 Gist ID
   - `GITHUB_GIST_TOKEN`：貼上剛剛的 Token

### 24 小時防休眠（Ping `/health`）
- 本專案已內建 GitHub Actions 定時喚醒排程（`.github/workflows/keepalive.yml`，預設每 10 分鐘 ping `https://tsl-sports-analytics.onrender.com/health`；若您的 Render 網址不同，可於 GitHub 倉庫 **Settings → Secrets and variables → Actions → Variables** 新增 `RENDER_URL`）。
- 若需更精準的固定間隔，亦可搭配免費的 **UptimeRobot** 或 **cron-job.org** 每 10～14 分鐘 ping 一次 `https://您的網址.onrender.com/health`。

