# YT Music 即時懸浮歌詞

這是一個免安裝複雜依賴的 YouTube Music 即時動態歌詞懸浮視窗工具，自動從 **LRCLIB** 抓取時間軸同步歌詞（`.lrc`），並支援 Chrome / Edge 的 **Document Picture-in-Picture（系統級永遠置頂懸浮視窗）**。

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `bookmarklet-installer.html` | **最推薦給一般使用者！** 免安裝油猴，拖曳到書籤列（我的最愛）即可一鍵開啟置頂懸浮歌詞 |
| `bookmarklet.txt` | 書籤版純文字網址（`javascript:...`），方便手動複製新增至書籤 |
| `index.html` | 獨立懸浮歌詞網頁主程式（直接雙擊就能用） |
| `ytm-userscript.user.js` | Tampermonkey 油猴腳本（v1.3.0），自動在 `music.youtube.com` 載入並支援 `bridge.py` 同步輸出 |
| `bridge.py` | 零依賴 Python 本機橋接伺服器（啟用 `http://localhost:9876` 系統級置頂 PiP 與雙向控制） |

---

## 四種使用方式

### 方式零：免安裝油猴 — 加到「我的最愛 / 書籤列」（最適合分享給朋友！）
1. 雙擊開啟 `bookmarklet-installer.html`
2. 按 `Ctrl + Shift + B`（Mac：`⌘ + Shift + B`）顯示瀏覽器書籤列
3. 把粉紅色的 **「♪ YT Music 懸浮歌詞」** 按鈕直接拖曳到書籤列放開（或按「複製書籤網址」手動貼到新增書籤的網址欄）
4. 打開 [YouTube Music](https://music.youtube.com) 播歌後，點一下書籤就會立刻彈出置頂懸浮歌詞！（再點一次可切換開關）

> 提示：書籤版同樣內建 v1.3.0 的 `< 3 秒` 快速競速搜尋、本地快取與自動預抓下一首；唯一差異是按 F5 重新整理或開新分頁後，只要再點一次書籤即可恢復。

### 方式一：免安裝 — 直接開啟 `index.html`（最簡單）
1. 雙擊開啟 `index.html`
2. 在 **「YT 連結播放」** 貼上任何 `https://music.youtube.com/watch?v=...` 或 YouTube 連結
3. 按下 **「彈出懸浮窗」** 即可拉出獨立迷你歌詞視窗

> 提示：部分官方 MV 會限制內嵌播放，遇到時請改用下方方式二或方式三。

### 方式二：推薦！直接在 YouTube Music 分頁置頂懸浮（免開 Python）
1. 瀏覽器安裝 **Tampermonkey** 擴充功能
2. 將 `ytm-userscript.user.js` 匯入 Tampermonkey 並啟用
3. 打開 [YouTube Music](https://music.youtube.com) 播放任何歌曲
4. 點擊右下角新增的 **「♪ 懸浮歌詞」** 按鈕，就會彈出**永遠置頂在所有應用程式上方的懸浮歌詞視窗**（`Shift + 點擊` 可切換為網頁內可拖曳浮窗）

### 方式三：完整雙向即時串聯（`index.html` + `bridge.py`）
1. 啟用方式二的 Tampermonkey 腳本
2. 在此資料夾執行：
   ```bash
   python bridge.py
   ```
3. 瀏覽器會自動開啟 `http://localhost:9876`（並自動連線 YT Music 分頁）
4. 點擊 **「彈出懸浮窗」** 即可使用完整版置頂 PiP 視窗；在網頁裡點擊播放/暫停、上/下一首或任意一句歌詞，也會**反向控制真正的 YouTube Music 分頁**！

---

## 快捷鍵與功能
- `Space`：播放 / 暫停
- `←` / `→`：快退 / 快進 2 秒
- `[` / `]`：歌詞時間偏移 `-0.2s` / `+0.2s`
- `P`：開啟 / 關閉懸浮視窗
- 支援**捲動 / 三句預覽 / 單句極簡**三種顯示模式
- 支援**點擊任意歌詞跳轉進度**、**切換多筆歌詞候選**、**拖曳匯入 `.lrc` / `.txt` 檔案**、以及 **設定字體大小、背景光暈與強調色**
