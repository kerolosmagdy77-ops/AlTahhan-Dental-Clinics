@echo off
cd /d "%~dp0"
title AL-TAHHAN DENTAL CLINICS Server
echo Starting AL-TAHHAN DENTAL CLINICS...
if not exist node_modules\express (
  echo Installing packages for the first time...
  call npm install
)
start "" http://localhost:3000
call npm start
pause
