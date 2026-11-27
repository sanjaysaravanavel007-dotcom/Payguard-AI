@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  echo Python virtual environment not found. Run: py -3 -m venv .venv
  pause
  exit /b 1
)
call .venv\Scripts\activate.bat
python -m uvicorn ml.service:app --host 127.0.0.1 --port 8000
pause
