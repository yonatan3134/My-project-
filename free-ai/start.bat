@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Free AI

where python >nul 2>nul || (
  echo Python is not installed. Install it from https://www.python.org/downloads/ ^(check "Add to PATH"^)
  pause & exit /b 1
)
where ollama >nul 2>nul || (
  echo Ollama is not installed. Installing with winget...
  winget install -e --id Ollama.Ollama || (
    echo Install Ollama manually from https://ollama.com/download and run this file again.
    pause & exit /b 1
  )
  echo Ollama installed. Close this window and run start.bat again.
  pause & exit /b 0
)

if not exist .venv (
  python -m venv .venv
)
call .venv\Scripts\activate.bat
pip install -q -r requirements.txt

rem Start Ollama in the background if it is not already running
ollama list >nul 2>nul || (start "" /min ollama serve & timeout /t 3 >nul)

if "%FREE_AI_MODEL%"=="" set FREE_AI_MODEL=huihui_ai/qwen3-abliterated:8b
ollama list | findstr /i /c:"%FREE_AI_MODEL%" >nul || (
  echo Downloading model %FREE_AI_MODEL% ^(one time, a few GB^)...
  ollama pull %FREE_AI_MODEL%
)

start "" http://127.0.0.1:8765
python server.py %*
