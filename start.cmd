@echo off
setlocal
pushd "%~dp0"
node server.mjs
if errorlevel 1 pause
popd
