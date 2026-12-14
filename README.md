# 運彩智析 · TSL Pro（台灣運彩五大球種即時盤口與滾動式預測網頁）

專為台灣運彩（[sportslottery.com.tw](https://www.sportslottery.com.tw/sportsbook/daily-coupons)）賠率、玩法與串關規則打造的全端響應式（電腦版＋手機版 PWA）運彩分析系統。

## 一鍵免費部屬至 Render 雲端（取得永久 24 小時固定 HTTPS 網址）

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/jovijan/tsl-sports-analytics)

## 核心特色

- **嚴格限定五大球種**：籃球（NBA）、足球（歐洲五大聯賽）、棒球（MLB，休賽期自動顯示休兵狀態）、網球（ATP／WTA）、美國冰球（NHL），排除其餘一切球種。
- **台灣運彩官方規則串關模擬單**：同場不可互串、單場／須串關檢核、最多 12 關、過關組合 $C(n,k)$ 複選、NT\$10 倍數與最低 NT\$100／最高 NT\$100,000 限額、最高派彩 NT\$2,000 萬與四捨五入至元。
- **五大權重因子預測引擎**：歷史數據、盤口變化、資金流動（銳利資金與 RLM）、他網賠率變化（國際盤去水勝率與台彩 EV 價差）、賽前球員傷兵分析。
- **每日 00:00（台北時間）自動排程**：自動結算昨日賽果與命中率、執行滾動式權重調參與細部參考項目增減，並產出今日賽事預測；每 10 分鐘自動巡檢最新賠率異動。
- **電腦版＋手機版 PWA 雙介面**：手機版支援底部固定導覽列、橫向球種篩選列、懸浮串關單按鈕與滑出式抽屜，支援「加入主畫面」。

## 本機啟動方式

```bash
npm install
npm start
```

預設啟動於 `http://localhost:3000`。
