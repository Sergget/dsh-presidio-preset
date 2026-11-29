# Electron 崩溃诊断 v4：排除输入法与虚拟显示器干扰
Set-Location $PSScriptRoot
$exe = "node_modules\electron\dist\electron.exe"

Write-Host "=== 当前干扰源 ===" -ForegroundColor Cyan
$ims = Get-Process | Where-Object { $_.ProcessName -match 'Sogou|QQPinyin|Baidu|WeChat|DingTalk' }
if ($ims) {
    Write-Host "  检测到可能注入 DLL 的进程:" -ForegroundColor Yellow
    $ims | ForEach-Object { Write-Host "    - $($_.ProcessName) (PID $($_.Id))" }
} else {
    Write-Host "  未检测到输入法/聊天类进程" -ForegroundColor Green
}

Write-Host "`n=== 显示适配器 ===" -ForegroundColor Cyan
Get-CimInstance Win32_VideoController | ForEach-Object { Write-Host "  - $($_.Name)" }

function Try-Run($label, [string[]]$a, $sec = 8) {
    $log = ".p.log"; $err = ".p.err"
    Remove-Item $log, $err -ErrorAction SilentlyContinue
    $p = Start-Process -FilePath $exe -ArgumentList $a -PassThru `
        -RedirectStandardOutput $log -RedirectStandardError $err -WorkingDirectory $PSScriptRoot
    for ($i = 1; $i -le $sec; $i++) { Start-Sleep -Seconds 1; if ($p.HasExited) { break } }
    if ($p.HasExited) {
        $c = $p.ExitCode; $hex = '0x{0:X8}' -f ($c -band 0xFFFFFFFF)
        Write-Host ("  {0,-38} exit={1} ({2})" -f $label, $c, $hex) -ForegroundColor $(if ($c -eq 0) {'Green'} else {'Red'})
    } else {
        Write-Host ("  {0,-38} ✓ 存活" -f $label) -ForegroundColor Green
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    Remove-Item $log, $err -ErrorAction SilentlyContinue
}

Write-Host "`n=== 每种配置重复 3 次（判断稳定性）===" -ForegroundColor Cyan
$configs = @(
    @{n='基线(无参数)'; a=@('packages/gui')},
    @{n='+no-sandbox'; a=@('--no-sandbox','packages/gui')},
    @{n='+no-sandbox+disable-gpu'; a=@('--no-sandbox','--disable-gpu','packages/gui')},
    @{n='全参数'; a=@('--no-sandbox','--disable-gpu','--disable-gpu-compositing','--disable-gpu-sandbox','--in-process-gpu','--disable-software-rasterizer','packages/gui')}
)
foreach ($c in $configs) {
    Write-Host "`n  [$($c.n)]"
    for ($i = 1; $i -le 3; $i++) { Try-Run "  第 $i 次" $c.a 6 }
}

Write-Host "`n=== 建议 ===" -ForegroundColor Magenta
if ($ims) {
    Write-Host "  1. 右键任务栏搜狗图标 → 退出，然后重跑本脚本"
    Write-Host "  2. 或改用微软拼音输入法测试"
}
Write-Host "  3. 若仍崩，设备管理器禁用 'GameViewer Virtual Display Adapter' 后重试"
