# 影譯字幕 — AI 影音即時翻譯播放器

使用 **Google Gemini API（本機瀏覽器直連，免架後端）** 打造的網頁版外語影音播放器，專為觀看無字幕的 **日文、英文、韓文** 影片而設計。

線上版（GitHub Pages）：`https://egotsai.github.io/ai-video-sub-player/`

---

## 核心特色

1. **自動鎖定「最大範圍主影片」**
   - **貼上 YouTube / Vimeo / Bilibili / NicoNico / 直連影片網址**：自動過濾側欄推薦與雜訊，乾淨呈現中間主影片。
   - **🎯 抓主影片書籤工具（Bookmarklet）**：拖曳到 Chrome 書籤列後，在**任何含多個影片的網頁**點一下，自動計算頁面上每個 `<video>` 與 `<iframe>` 的像素面積，鎖定範圍最大的主影片並帶入本播放器。
   - **✂️ 分頁框選鎖定主影片**：在擷取任意 Chrome 分頁時，可一鍵框選畫面中間的主影片區域，GPU 無損放大只看主畫面。

2. **雙重字幕翻譯引擎（背景預譯 + 即時聽譯）**
   - **YouTube / 本機影片「後台漸進預譯」**：直接透過 **Gemini Interactions API**（優先只讀取音軌層大幅節省額度），從目前播放秒數起每 2 分鐘分段後台預譯，精準對齊時間軸、點擊任一句即跳轉、本機快取重看免重付費，並支援一鍵匯出 `.srt` 字幕檔。
   - **任意 Chrome 分頁「即時語音翻譯」**：透過 Chrome `getDisplayMedia` 擷取分頁畫面與聲音，提供兩種模式隨時切換：
     - **⚡ 分段超省模式（`gemini-3.5-flash-lite` / `gemini-4-hydrogen`）**：自動靜音斷句（VAD），高精準又省額度。
     - **🚀 極速同傳模式（`gemini-3.8-live`）**：WebSocket 超低延遲即時流式字幕，支援長片自動續傳。

3. **與「隨身口譯官」無縫共用 Gemini API Key**
   - 同屬 `egotsai.github.io` 網域，若先前已在「隨身口譯官」設定過 Gemini API Key，開啟本站時會自動沿用本機金鑰（純本機 `localStorage`，絕不傳送到第三方伺服器）。
