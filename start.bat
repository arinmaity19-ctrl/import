@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH.
  echo Install it from https://nodejs.org and try again.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm install --no-audit --no-fund || goto :failed
)

if not exist ".env" (
  echo Creating .env with a random session secret...
  node -e "const fs=require('fs'),c=require('crypto');fs.writeFileSync('.env','PORT=3000\nSESSION_SECRET='+c.randomBytes(32).toString('hex')+'\nDATA_DIR=./data\nMAX_FILE_MB=1024\nQUOTA_MB=500\nADMIN_USERNAME=admin\n')"
)

echo.
echo Starting Dropzone Lite at http://localhost:3000
echo Close this window to stop the server.
echo.

start "" "http://localhost:3000"
node --env-file=.env server.js
goto :eof

:failed
echo.
echo Setup failed. See the messages above.
pause
