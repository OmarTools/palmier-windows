@echo off
rem Dev app launcher (detached): electron-vite dev with the diagnostics env.
set PALMIER_SHOT=1
set PALMIER_FFMPEG_GRAPH=1
cd /d "C:\Users\aottw\Documents\Default Project\palmier-windows"
start "palmier-dev" /b "C:\Program Files\nodejs\node.exe" "node_modules\electron-vite\bin\electron-vite.js" dev -- --remote-debugging-port=9333
