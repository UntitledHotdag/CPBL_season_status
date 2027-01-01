# 會員系統設定步驟

會員功能預設關閉。照這份做完第 1 步，再做 2、3、4 其中一種，測試站就能登入；正式站要到第 6 步才會開。
沒設定的登入方式不會出現按鈕，所以可以一種一種來。

> **密鑰不要貼到對話、文件或 GitHub。** 一律用 `npx wrangler secret put`，在終端機跳出提示時貼上。

> 指令裡的 `--env=""` 代表測試站，引號裡保持空白，不要填任何東西。

## 1. 資料表與會員密鑰（必做）

先在測試站的資料庫建立會員資料表，列出的清單應該只有 `0004_members.sql`：

```bash
npm run db:migrate:staging
```


再產生一串亂數，直接存進測試站：

```bash
openssl rand -hex 32 | npx wrangler secret put MEMBER_SECRET --env=""
```

測試站與正式站要用不同的密鑰。更換密鑰只會讓進行中的登入和驗證碼失效，不會影響會員資料。

## 2. LINE 登入

1. 到 [LINE Developers Console](https://developers.line.biz/console/) 建立 Provider，再建立一個 **LINE Login** channel，類型選 Web app。
2. 在 **LINE Login** 分頁的 Callback URL 填入（一行一個）：
   ```
   https://staging.mybaseballgame.com/api/auth/line/callback
   https://mybaseballgame.com/api/auth/line/callback
   https://www.mybaseballgame.com/api/auth/line/callback
   ```
3. 把 Channel ID 和 Channel secret 存進測試站：
   ```bash
   npx wrangler secret put LINE_CHANNEL_ID --env=""
   npx wrangler secret put LINE_CHANNEL_SECRET --env=""
   ```
4. Channel 狀態是 Developing 時，只有你加入的管理員和測試者能登入，適合封閉測試。公開前改成 Published；**改了就不能再改回 Developing**。
5. Provider 和頻道地區建立後不能更換。這個專案要用自己的 Provider，日後的 LINE 官方帳號也放在同一個。
6. 選做：
   - 要取得 Email：在 Basic settings → OpenID Connect 按 Apply，核准後執行 `npx wrangler secret put LINE_EMAIL_SCOPE --env=""`，值填 `true`。**沒核准就打開會讓登入失敗。**
   - 要在登入時邀請加官方帳號好友：先把官方帳號連結到這個 channel，再設定 `LINE_BOT_PROMPT`，值填 `normal`。

## 3. Google 登入

1. 到 [Google Cloud Console](https://console.cloud.google.com/) 建立專案，設定 OAuth 同意畫面：使用者類型選 External，權限只需要 `openid` 和 `email`，隱私權連結填 `https://mybaseballgame.com/#privacy`。
2. 建立 OAuth 用戶端 ID，類型選 Web application，已授權的重新導向 URI 填：
   ```
   https://staging.mybaseballgame.com/api/auth/google/callback
   https://mybaseballgame.com/api/auth/google/callback
   https://www.mybaseballgame.com/api/auth/google/callback
   ```
3. 存進測試站：
   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID --env=""
   npx wrangler secret put GOOGLE_CLIENT_SECRET --env=""
   ```
4. 發布狀態是 Testing 時，只有列在測試使用者名單的人能登入。公開前改成 In production。

Google 不允許在 IG、Threads、LINE 這類 App 內建的瀏覽器登入，網站會自動改成提示用瀏覽器開啟。

## 4. Email 驗證碼

1. Cloudflare 後台 → Email Service → Email Sending，加入網域 `mybaseballgame.com`，照指示完成 DNS 設定。
2. 免費方案只能寄給你自己驗證過的信箱，足夠測試。要寄給一般會員，需升級 Workers Paid（每月 5 美元起，含 3,000 封，之後每 1,000 封 0.35 美元）。升級前請在後台確認當時的價格。
3. 打開 `wrangler.jsonc` 裡 `send_email` 那一行的註解。沒完成第 1 項之前不要打開。
4. 需要 Turnstile。測試站若已設定過 `TURNSTILE_SITE_KEY` 和 `TURNSTILE_SECRET_KEY` 就不用再做。
5. 對外信箱 `hello@mybaseballgame.com`：Cloudflare → Email Routing，轉寄到你的信箱。隱私權說明會公開這個地址，公開前一定要能收信。

寄信上限由 `EMAIL_DAILY_LIMIT` 控制（測試站 50 封、正式站 200 封），避免被濫用時產生費用。

## 5. 測試站驗收

用手機和電腦各登入一次，確認：

- [ ] 每一種登入方式都能進去；取消登入會回到登入頁並顯示提示
- [ ] 手機勾選後，電腦重新整理會看到；電腦取消勾選，手機也會跟著取消
- [ ] 兩台原本各有紀錄時，會先問要不要合併；合併後可以復原
- [ ] 開飛航模式勾選，恢復連線後會補上
- [ ] 從 LINE、Threads、IG 點網址開啟，登入頁的提示正確
- [ ] 下載資料、登出、刪除帳號都正常；刪除後再登入是全新帳號

## 6. 正式站上線

- [ ] 決定營運者名稱，填入 `tools/build.py` 的 `MEMBER_OPERATOR`（沒填會擋住建置）
- [ ] 隱私權說明（`src/members.js` 的 `renderPrivacy`）請律師看過
- [ ] `hello@mybaseballgame.com` 收得到信
- [ ] 正式站資料表：合併到 `main` 之前先執行 `npm run db:migrate:production`
- [ ] 第 1～4 步的密鑰，把 `--env=""` 換成 `--env production` 各存一次；`MEMBER_SECRET` 用新的一組
- [ ] 正式站的 Turnstile 已設定
- [ ] `wrangler.jsonc` 的 `env.production`：`MEMBERS_ENABLED` 改 `"true"`，並加上 `send_email`
- [ ] `tools/build.py`：`MEMBERS_LIVE = True`，重新建置
- [ ] LINE channel 改 Published；Google 改 In production

**緊急關閉**：把 `MEMBERS_LIVE` 改回 `False`、`MEMBERS_ENABLED` 改回 `"false"` 後部署。會員資料保留，球迷裝置上的紀錄不受影響，網站照常可用。

## 本機開發

`.dev.vars` 加上 `.dev.vars.example` 最後那一段（`MEMBER_SECRET` 至少 32 字元），執行 `npm run db:migrate:local && npm run dev`。
`EMAIL_TEST_MODE=true` 時不會寄信，驗證碼會直接填進欄位；只在 `ENVIRONMENT=development` 有效。
