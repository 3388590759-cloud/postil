# 在测试应用启动前初始化桌面管理器，仅移动该次启动的 Postil 进程的文档窗口。
param([int]$Number, [string]$StateDir, [int]$ParentProcessId)
$ErrorActionPreference = 'Stop'
try {
    $parent = Get-Process -Id $ParentProcessId
    Import-Module (Join-Path $env:LOCALAPPDATA 'PostilTests/VirtualDesktop/VirtualDesktop.psd1') -DisableNameChecking
    if ($Number -lt 1 -or $Number -gt (Get-DesktopCount)) { throw "Virtual desktop $Number does not exist" }
    $target = Get-Desktop ($Number - 1)
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class PostilTestWindows {
    delegate bool EnumProc(IntPtr hwnd, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr param);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int len);
    public static List<IntPtr> Of(uint owner) {
        var result = new List<IntPtr>();
        EnumWindows((hwnd, _) => {
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == owner) {
                var text = new StringBuilder(1024);
                GetWindowText(hwnd, text, text.Capacity);
                var name = text.ToString();
                if (name == "Postil" || name.EndsWith(" - Postil", StringComparison.Ordinal)) result.Add(hwnd);
            }
            return true;
        }, IntPtr.Zero);
        return result;
    }
}
'@
    $stateFile = Join-Path $StateDir 'windows.txt'
    [IO.File]::WriteAllText((Join-Path $StateDir 'ready'), "$Number")
    $appId = [Console]::ReadLine()
    if (!$appId) { exit }
    $app = Get-Process -Id ([int]$appId)
    $last = ''
    while (!$app.HasExited -and !$parent.HasExited) {
        $placed = foreach ($handle in [PostilTestWindows]::Of($app.Id)) {
            try {
                if ((Get-DesktopFromWindow $handle | Get-DesktopIndex) -ne $Number - 1) {
                    Move-Window -Desktop $target -Hwnd $handle | Out-Null
                }
                if ((Get-DesktopFromWindow $handle | Get-DesktopIndex) -eq $Number - 1) { $handle.ToInt64() }
            } catch { continue } # 创建、关闭中的窗口可能暂时无法取得桌面归属。
        }
        $snapshot = "$($app.Id) " + (@($placed) -join ' ')
        if ($snapshot -ne $last) {
            [IO.File]::WriteAllText($stateFile, $snapshot)
            $last = $snapshot
        }
        Start-Sleep -Milliseconds 40
    }
} catch {
    [IO.File]::WriteAllText((Join-Path $StateDir 'error.txt'), $_.Exception.Message)
    exit 1
}
