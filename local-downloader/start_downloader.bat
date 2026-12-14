@echo off
title AI Video Sub Player - Local Downloader (127.0.0.1:8788)
cd /d "%~dp0"
set PYTHONUTF8=1
python -c "import yt_dlp" >nul 2>&1
if errorlevel 1 (
  echo Installing yt-dlp and imageio-ffmpeg...
  pip install --user yt-dlp imageio-ffmpeg
)
python server.py --open
if errorlevel 1 pause
