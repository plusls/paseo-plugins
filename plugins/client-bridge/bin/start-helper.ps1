# 通过 `irm <raw-url> | iex` 执行默认的 start；其他动作使用
# `& ([scriptblock]::Create((irm <raw-url>))) status` 这样把动作作为参数传入。
# 只负责下载 helper、寻找 Paseo 或 Node、把动作交给 client-helper.cjs；
# start/status/stop/restart 的逻辑都在 helper 里，这个脚本不解析 ready、不调用 health、不结束进程。
# start 在前台执行 helper 的 background 动作，由 helper 自己拉起脱离控制台的子进程，
# stdout/stderr 写到 <PASEO_HOME>\client-helper\helper-<时间>.out.log 和 .err.log；
# 这样关闭 PowerShell 不会结束 helper。restart 整条交给 helper 的 restart 动作，由它在一个进程里先 stop 再以后台方式启动；
# status/stop 仍在前台执行。
# 字符串字面量必须保持 ASCII：Windows PowerShell 5.1 会把无 BOM 的 UTF-8 脚本按 ANSI 读取，
# 中文全角标点会破坏引号解析。中文只放在注释里。

$helperAction = if ($args.Count -ge 1) {
  [string]$args[0]
} else {
  "start"
}

& {
  $ProgressPreference = "SilentlyContinue"
  $helperUrl = "https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/client-helper.cjs"

  if ($env:PASEO_HOME) { $paseoHome = $env:PASEO_HOME } else { $paseoHome = Join-Path $HOME ".paseo" }
  if ($paseoHome -eq "~") {
    $paseoHome = $HOME
  } elseif ($paseoHome.StartsWith("~/") -or $paseoHome.StartsWith("~\")) {
    $paseoHome = Join-Path $HOME $paseoHome.Substring(2)
  }
  $paseoHome = [System.IO.Path]::GetFullPath($paseoHome)
  $helperDir = Join-Path $paseoHome "client-helper"
  $helperPath = Join-Path $helperDir "client-helper.cjs"

  try {
    New-Item -ItemType Directory -Force -ErrorAction Stop $helperDir | Out-Null
  } catch {
    throw "Failed to create directory: $helperDir`n$($_.Exception.Message)"
  }

  $tempPath = "$helperPath.$PID.tmp"
  try {
    Invoke-WebRequest -Uri $helperUrl -OutFile $tempPath -MaximumRedirection 5 -UseBasicParsing -ErrorAction Stop
    Move-Item -Force -ErrorAction Stop $tempPath $helperPath
  } catch {
    Remove-Item -Force -ErrorAction SilentlyContinue $tempPath
    if (Test-Path -LiteralPath $helperPath) {
      Write-Warning "Failed to download client-helper.cjs; using the local copy at $helperPath"
    } else {
      throw "Failed to download client-helper.cjs: $helperUrl`n$($_.Exception.Message)"
    }
  }

  $paseoExe = $null
  if ($env:PASEO_EXE -and (Test-Path -LiteralPath $env:PASEO_EXE)) {
    $paseoExe = (Resolve-Path -LiteralPath $env:PASEO_EXE).Path
  }
  if (-not $paseoExe) {
    $running = Get-Process -Name Paseo -ErrorAction SilentlyContinue |
      Where-Object { $_.Path } |
      Select-Object -First 1
    if ($running) { $paseoExe = $running.Path }
  }
  if (-not $paseoExe) {
    $candidates = @(
      (Join-Path $env:LOCALAPPDATA "Programs\Paseo\Paseo.exe"),
      (Join-Path $env:LOCALAPPDATA "Paseo\Paseo.exe"),
      (Join-Path $env:ProgramFiles "Paseo\Paseo.exe")
    )
    if (${env:ProgramFiles(x86)}) {
      $candidates += (Join-Path ${env:ProgramFiles(x86)} "Paseo\Paseo.exe")
    }
    foreach ($candidate in $candidates) {
      if (Test-Path -LiteralPath $candidate) { $paseoExe = $candidate; break }
    }
  }

  $nodeExe = $null
  if (-not $paseoExe) {
    $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCommand) { $nodeExe = $nodeCommand.Source }
  }

  if (-not $paseoExe -and -not $nodeExe) {
    throw "Paseo.exe was not found and node is not installed. Set `$env:PASEO_EXE = 'C:\full\path\Paseo.exe' and retry."
  }

  # 统一调用入口：有 Paseo 时用 Electron 的 node 模式运行 helper，否则用系统 node。
  function Invoke-Helper {
    param([string]$Action)
    if ($paseoExe) {
      Write-Host "Paseo: $paseoExe"
      $previousElectronRunAsNode = $env:ELECTRON_RUN_AS_NODE
      $env:ELECTRON_RUN_AS_NODE = "1"
      try {
        & $paseoExe $helperPath $Action
      } finally {
        # $env: 是进程级的，不加 finally 会留在用户的 PowerShell 会话里。
        if ($null -eq $previousElectronRunAsNode) {
          Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        } else {
          $env:ELECTRON_RUN_AS_NODE = $previousElectronRunAsNode
        }
      }
    } else {
      Write-Host "Node: $nodeExe"
      & $nodeExe $helperPath $Action
    }
  }

  Write-Host "helper: $helperPath"
  Write-Host "action: $helperAction"

  # restart 不在这里拆成 stop 和 background 两次调用：PowerShell 在控制台里调用 GUI 子系统的 Paseo.exe 不会等它退出，
  # 两个进程并发时 background 会抢在 stop 之前看到还在运行的旧实例并按 already running 返回，结果只停不起。
  # restart 整条交给 helper，由它在一个进程里先 stop 再以后台方式启动；stop 失败时它同样继续启动。
  if ($helperAction -eq "start") {
    # 由 helper 自己创建脱离控制台的子进程；这里必须前台等待 background 返回，
    # 不能再用 Start-Process，否则关闭 PowerShell 时 helper 会一起退出。
    Invoke-Helper "background"
  } else {
    Invoke-Helper $helperAction
  }

  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
    Write-Warning "client-helper exited with code $LASTEXITCODE"
  }
}
