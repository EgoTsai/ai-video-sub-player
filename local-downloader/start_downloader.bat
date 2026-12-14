@echo off
chcp 65001 >nul
title 影譯字幕 — 本機高速影片下載助手 (127.0.0.1:8788)
cd /d "%~dp0"
echo 正在檢查並啟動「影譯字幕 本機高速影片下載助手」...
python -c "import yt_dlp" 2>nul
if errorlevel 1 (
  echo 初次啟動：正在自動安裝 yt-dlp 與 imageio-ffmpeg...
  pip install --user yt-dlp imageio-ffmpeg
)
python server.py
pause
