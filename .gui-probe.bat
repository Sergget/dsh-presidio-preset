@echo off
echo === Electron GUI 诊断 === > .gui-probe.log
echo SESSIONNAME=%SESSIONNAME% >> .gui-probe.log
echo ELECTRON_RUN_AS_NODE=%ELECTRON_RUN_AS_NODE% >> .gui-probe.log
echo. >> .gui-probe.log
echo [1] 版本检查 >> .gui-probe.log
node_modules\electron\dist\electron.exe --version >> .gui-probe.log 2>&1
echo exit=%ERRORLEVEL% >> .gui-probe.log
echo. >> .gui-probe.log
echo [2] 启动 GUI >> .gui-probe.log
node_modules\electron\dist\electron.exe packages\gui --enable-logging >> .gui-probe.log 2>&1
echo exit=%ERRORLEVEL% >> .gui-probe.log
