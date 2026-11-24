param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$CliArgs
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding           = [System.Text.Encoding]::UTF8

$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$CliEntry   = Join-Path $ScriptRoot 'src\cli.mjs'

function Find-AntigravityExe {
  param([string]$CustomPath)

  $candidates = @()
  if ($CustomPath) {
    $resolved = $CustomPath.Trim('"')
    if (Test-Path -LiteralPath $resolved -PathType Leaf) {
      if ($resolved.ToLower().EndsWith('.exe')) {
        $candidates += $resolved
      } else {
        $resDir = Split-Path -Parent $resolved
        $candidates += (Join-Path (Split-Path -Parent $resDir) 'Antigravity.exe')
      }
    } elseif (Test-Path -LiteralPath $resolved -PathType Container) {
      $candidates += (Join-Path $resolved 'Antigravity.exe')
      $candidates += (Join-Path (Split-Path -Parent $resolved) 'Antigravity.exe')
    }
  }

  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\Antigravity.exe')
  }
  if ($env:ProgramFiles) {
    $candidates += (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe')
  }
  if (${env:ProgramFiles(x86)}) {
    $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Antigravity\Antigravity.exe')
  }

  foreach ($exe in $candidates) {
    if ($exe -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
      return $exe
    }
  }
  return $null
}

function Test-NodeRuntime {
  param(
    [string]$Executable,
    [bool]$UseElectronAsNode
  )
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Executable
    $psi.Arguments = '-v'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding  = [System.Text.Encoding]::UTF8
    if ($UseElectronAsNode) {
      $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
      $psi.EnvironmentVariables['ELECTRON_NO_ASAR'] = '1'
    }
    $proc = [System.Diagnostics.Process]::Start($psi)
    $errTask = $proc.StandardError.ReadToEndAsync()
    $out = $proc.StandardOutput.ReadToEnd()
    $null = $errTask.GetAwaiter().GetResult()
    $proc.WaitForExit(8000) | Out-Null
    if (-not $proc.HasExited) {
      try { $proc.Kill() } catch {}
      return $null
    }
    if ($proc.ExitCode -eq 0 -and $out.Trim() -match '^v\d+\.') {
      return $out.Trim()
    }
  } catch {
    return $null
  }
  return $null
}

function Resolve-JsRuntime {
  param([string]$CustomPath)

  # 1. 优先使用 Antigravity.exe 内置 Node.js 运行时（真正零外部依赖）
  $agyExe = Find-AntigravityExe -CustomPath $CustomPath
  if ($agyExe) {
    $ver = Test-NodeRuntime -Executable $agyExe -UseElectronAsNode $true
    if ($ver) {
      return @{
        Executable = $agyExe
        ElectronAsNode = $true
        Version = $ver
        Label = "Antigravity 内置 Node.js ($ver)"
      }
    }
  }

  # 2. 回退到系统 PATH 中的 node（防止未来官方启用 Fuse 禁用 EnableRunAsNode）
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd) {
    $ver = Test-NodeRuntime -Executable $nodeCmd.Source -UseElectronAsNode $false
    if ($ver) {
      return @{
        Executable = $nodeCmd.Source
        ElectronAsNode = $false
        Version = $ver
        Label = "系统 Node.js ($ver)"
      }
    }
  }

  return $null
}

function Quote-Arg {
  param([string]$Arg)
  if ($Arg -match '[\s"]') {
    return '"' + ($Arg -replace '"', '\"') + '"'
  }
  return $Arg
}

function Invoke-CoreCli {
  param(
    [hashtable]$Runtime,
    [string[]]$Arguments
  )

  $allArgs = @($CliEntry) + $Arguments
  $argString = ($allArgs | ForEach-Object { Quote-Arg $_ }) -join ' '

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Runtime.Executable
  $psi.Arguments = $argString
  $psi.WorkingDirectory = $ScriptRoot
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding  = [System.Text.Encoding]::UTF8

  if ($Runtime.ElectronAsNode) {
    $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $psi.EnvironmentVariables['ELECTRON_NO_ASAR'] = '1'
  }

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi

  $null = $proc.Start()
  # 异步消费 stderr，彻底避免 stderr 缓冲区满时与 stdout 读取形成管道死锁
  $errTask = $proc.StandardError.ReadToEndAsync()
  while (-not $proc.StandardOutput.EndOfStream) {
    $line = $proc.StandardOutput.ReadLine()
    Write-Host $line
  }
  $proc.WaitForExit()
  $errText = $errTask.GetAwaiter().GetResult()

  if ($errText) {
    Write-Host $errText -ForegroundColor Red
  }
  return $proc.ExitCode
}

# 若直接带命令行参数启动（例如 .\launcher.ps1 apply / status），直接透传执行
if ($CliArgs -and $CliArgs.Count -gt 0) {
  $customPathArg = $null
  for ($i = 0; $i -lt $CliArgs.Count - 1; $i++) {
    if ($CliArgs[$i] -eq '--path') {
      $customPathArg = $CliArgs[$i + 1]
      break
    }
  }
  $rt = Resolve-JsRuntime -CustomPath $customPathArg
  if (-not $rt) {
    Write-Host '[错误] 未检测到可用的 Antigravity.exe 内置运行时或系统 Node.js。' -ForegroundColor Red
    Write-Host '       请先安装官方 Antigravity，或使用 --path 参数指定安装目录。' -ForegroundColor Yellow
    exit 1
  }
  $code = Invoke-CoreCli -Runtime $rt -Arguments $CliArgs
  exit $code
}

# 交互式中文菜单模式
$CustomTargetPath = $null
while ($true) {
  Clear-Host
  $rt = Resolve-JsRuntime -CustomPath $CustomTargetPath

  Write-Host '======================================================' -ForegroundColor Cyan
  Write-Host '       su_Antigravity_CN · 零依赖中文汉化工具' -ForegroundColor Cyan
  Write-Host '       开源协议: CC BY-NC-SA 4.0（禁止商用·须署名）' -ForegroundColor DarkCyan
  Write-Host '======================================================' -ForegroundColor Cyan
  if ($rt) {
    Write-Host "  运行时引擎 : $($rt.Label)" -ForegroundColor Green
  } else {
    Write-Host '  运行时引擎 : 未检测到（请先安装 Antigravity 或按 [6] 指定目录）' -ForegroundColor Red
  }
  if ($CustomTargetPath) {
    Write-Host "  指定路径   : $CustomTargetPath" -ForegroundColor Yellow
  } else {
    Write-Host '  目标路径   : 自动探测' -ForegroundColor Gray
  }
  Write-Host '------------------------------------------------------'
  Write-Host '  [1] 一键汉化 Antigravity（自动防降级备份并重启）'
  Write-Host '  [2] 一键还原官方原版（字节级恢复，防降级）'
  Write-Host '  [3] 查看当前版本、汉化与备份状态'
  Write-Host '  [4] 开启 AI 中文回复全局规则 (~/.gemini/GEMINI.md)'
  Write-Host '  [5] 移除 AI 中文回复全局规则'
  Write-Host '  [6] 手动指定 Antigravity 安装目录 / app.asar'
  Write-Host '  [0] 退出'
  Write-Host '------------------------------------------------------'

  $choice = Read-Host '请输入选项编号并回车'
  $extraArgs = @()
  if ($CustomTargetPath) {
    $extraArgs = @('--path', $CustomTargetPath)
  }

  switch ($choice.Trim()) {
    '1' {
      if (-not $rt) {
        Write-Host "`n[错误] 缺少运行时，请先确认已安装 Antigravity 或按 [6] 指定路径。" -ForegroundColor Red
      } else {
        Write-Host ''
        $null = Invoke-CoreCli -Runtime $rt -Arguments (@('apply') + $extraArgs)
      }
      Read-Host "`n按回车键返回主菜单"
    }
    '2' {
      if (-not $rt) {
        Write-Host "`n[错误] 缺少运行时。" -ForegroundColor Red
      } else {
        Write-Host ''
        $null = Invoke-CoreCli -Runtime $rt -Arguments (@('restore') + $extraArgs)
      }
      Read-Host "`n按回车键返回主菜单"
    }
    '3' {
      if (-not $rt) {
        Write-Host "`n[错误] 缺少运行时。" -ForegroundColor Red
      } else {
        Write-Host ''
        $null = Invoke-CoreCli -Runtime $rt -Arguments (@('status') + $extraArgs)
      }
      Read-Host "`n按回车键返回主菜单"
    }
    '4' {
      if (-not $rt) {
        Write-Host "`n[错误] 缺少运行时。" -ForegroundColor Red
      } else {
        Write-Host ''
        $null = Invoke-CoreCli -Runtime $rt -Arguments @('ai-chinese', 'on')
      }
      Read-Host "`n按回车键返回主菜单"
    }
    '5' {
      if (-not $rt) {
        Write-Host "`n[错误] 缺少运行时。" -ForegroundColor Red
      } else {
        Write-Host ''
        $null = Invoke-CoreCli -Runtime $rt -Arguments @('ai-chinese', 'off')
      }
      Read-Host "`n按回车键返回主菜单"
    }
    '6' {
      $inputPath = Read-Host '请输入 Antigravity 安装目录、Antigravity.exe 或 app.asar 路径（留空恢复自动探测）'
      $trimmed = $inputPath.Trim().Trim('"')
      if (-not $trimmed) {
        $CustomTargetPath = $null
        Write-Host '已切换回自动探测。' -ForegroundColor Green
      } elseif (Test-Path -LiteralPath $trimmed) {
        $CustomTargetPath = $trimmed
        Write-Host "已设置目标路径: $CustomTargetPath" -ForegroundColor Green
      } else {
        Write-Host "路径不存在: $trimmed" -ForegroundColor Red
      }
      Start-Sleep -Milliseconds 900
    }
    '0' {
      exit 0
    }
    default {
      Write-Host '无效选项，请重新输入。' -ForegroundColor Yellow
      Start-Sleep -Milliseconds 700
    }
  }
}
