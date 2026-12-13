# 打包脚本 —— 白名单方式：只拷贝运行需要的文件
#
# 为什么用白名单而不是"排除几个"：
#   data\       里有数据库（所有请求正文、附件）和 config.json（面板令牌、API Key）
#   .workbuddy\ 里有项目记忆与 AI 会话数据
# 这两样一旦进包，等于把密钥和对话记录一起发出去。白名单能保证以后新增的
# 敏感文件默认不会被带进去。
#
# 用法：
#   双击 打包.bat
#   powershell -File tools\pack.ps1 -Format zip -Name OpenHuman-lite

[CmdletBinding()]
param(
  [string]$OutDir = '',
  [string]$Name = 'OpenHI',
  [ValidateSet('auto', '7z', 'zip')][string]$Format = '7z',
  [switch]$KeepStaging
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot          # 仓库根目录
$pkgDirName = 'OpenHI'                            # 压缩包里的顶层目录名

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }

# ---------------------------------------------------------------- 1. 准备

$pkg = $null
try { $pkg = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
$version = '0.0.0'
if ($pkg -and $pkg.version) { $version = $pkg.version }

if (-not $OutDir) { $OutDir = Join-Path $root 'dist' }
if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

$staging = Join-Path ([System.IO.Path]::GetTempPath()) ("oh-pack-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$dest = Join-Path $staging $pkgDirName
New-Item -ItemType Directory -Path $dest -Force | Out-Null

Say ''
Say '========================================' Cyan
Say "  OpenHuman 打包  v$version" Cyan
Say '========================================' Cyan
Say ''

# ---------------------------------------------------------------- 2. 白名单拷贝

$files = @(
  'server.js',
  'package.json',
  'README.md',
  '自测.bat',
  '启动服务.exe',
  '值守台.exe'
)

$dirs = @('src', 'public', 'scripts', 'tools')

Say '打包内容：' White
foreach ($f in $files) {
  $src = Join-Path $root $f
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination $dest -Force
    Say ("  + {0}" -f $f) Green
  } else {
    Say ("  - {0}（不存在，跳过）" -f $f) DarkYellow
  }
}
foreach ($d in $dirs) {
  $src = Join-Path $root $d
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination $dest -Recurse -Force
    Say ("  + {0}\" -f $d) Green
  } else {
    Say ("  - {0}\（不存在，跳过）" -f $d) DarkYellow
  }
}

# 清掉误入的临时文件
$junkFiles = Get-ChildItem -LiteralPath $dest -Recurse -Force -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like '*.log' -or $_.Name -eq '.DS_Store' -or $_.Name -like '*.tmp' }
foreach ($jf in $junkFiles) { Remove-Item -LiteralPath $jf.FullName -Force -ErrorAction SilentlyContinue }

$junkDirs = Get-ChildItem -LiteralPath $dest -Recurse -Force -Directory -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -eq '__pycache__' -or $_.Name -eq 'node_modules' }
foreach ($jd in $junkDirs) { Remove-Item -LiteralPath $jd.FullName -Recurse -Force -ErrorAction SilentlyContinue }

Say ''
Say '排除项（永远不进包）：' White
Say '  - data\        数据库 + config.json（含面板令牌、API Key、全部对话记录）' DarkGray
Say '  - .workbuddy\  项目记忆与 AI 会话数据' DarkGray
Say '  - .git\  node_modules\  *.7z  *.zip  dist\' DarkGray

# ---------------------------------------------------------------- 3. 安全检查

$dbLeak = Get-ChildItem -LiteralPath $dest -Recurse -Force -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Extension -in @('.db', '.db-wal', '.db-shm', '.sqlite') }
if ($dbLeak) {
  Remove-Item -LiteralPath $staging -Recurse -Force
  throw ("打包中止：发现数据库文件 " + ($dbLeak.Name -join ', '))
}

# 用当前真实的令牌/密钥去比对，防止哪天配置被误拷进来
$secrets = @()
$cfgPath = Join-Path $root 'data\config.json'
if (Test-Path -LiteralPath $cfgPath) {
  try {
    $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.panel -and $cfg.panel.token) { $secrets += [string]$cfg.panel.token }
    if ($cfg.server -and $cfg.server.apiKey) { $secrets += [string]$cfg.server.apiKey }
  } catch {}
}

if ($secrets.Count -gt 0) {
  $textExt = @('.js', '.json', '.md', '.txt', '.bat', '.html', '.css', '.cpp', '.ps1', '.yml', '.yaml')
  $hits = @()
  foreach ($f in (Get-ChildItem -LiteralPath $dest -Recurse -Force -File -ErrorAction SilentlyContinue)) {
    if ($textExt -notcontains $f.Extension.ToLower()) { continue }
    $content = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
    if (-not $content) { continue }
    foreach ($s in $secrets) {
      if ($s.Length -ge 8 -and $content.Contains($s)) { $hits += ("{0} 里含真实令牌" -f $f.Name) }
    }
  }
  if ($hits.Count -gt 0) {
    Remove-Item -LiteralPath $staging -Recurse -Force
    throw ("打包中止：检测到真实凭据被带进包里 -> " + ($hits -join '；'))
  }
  Say ''
  Say '凭据检查：通过（包里没有出现当前的令牌 / API Key）' Green
}

# ---------------------------------------------------------------- 4. 压缩

$sevenZip = $null
if ($Format -ne 'zip') {
  # 1) 注册表最可靠（7-Zip 安装时可以装在任意盘）
  foreach ($k in @('HKLM:\SOFTWARE\7-Zip', 'HKCU:\SOFTWARE\7-Zip', 'HKLM:\SOFTWARE\WOW6432Node\7-Zip')) {
    if (-not (Test-Path $k)) { continue }
    $dir = (Get-ItemProperty -Path $k -Name 'Path' -ErrorAction SilentlyContinue).Path
    if (-not $dir) { continue }
    $exe = Join-Path $dir '7z.exe'
    if ((Test-Path -LiteralPath $exe) -and ((Get-Item -LiteralPath $exe).Length -gt 100000)) { $sevenZip = $exe; break }
  }

  # 2) PATH
  if (-not $sevenZip) {
    $cmd = Get-Command '7z.exe' -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
      # 排除 p7zip 那种几十字节的 shell 包装
      if ((Get-Item -LiteralPath $cmd.Source).Length -gt 100000) { $sevenZip = $cmd.Source }
    }
  }

  # 3) 常见安装位置
  if (-not $sevenZip) {
    $candidates = @(
      'C:\Program Files\7-Zip\7z.exe',
      'C:\Program Files (x86)\7-Zip\7z.exe',
      (Join-Path $env:LOCALAPPDATA 'Programs\7-Zip\7z.exe')
    )
    foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { $sevenZip = $c; break } }
  }
}

$useSeven = ($sevenZip -ne $null -and $Format -ne 'zip')
if ($Format -eq '7z' -and -not $useSeven) {
  Remove-Item -LiteralPath $staging -Recurse -Force
  throw '指定了 7z 但没找到 7z.exe，装一个 7-Zip 或改用 -Format zip'
}

if ($useSeven) { $ext = '.7z' } else { $ext = '.zip' }
$outPath = Join-Path $OutDir ($Name + $ext)
if (Test-Path -LiteralPath $outPath) { Remove-Item -LiteralPath $outPath -Force }

Say ''
if ($useSeven) {
  Say ("压缩中（7z -mx=9）：{0}" -f (Split-Path -Leaf $outPath)) White
  Push-Location $staging
  try {
    & $sevenZip a -t7z -mx=9 -mmt=on -bso0 -bsp0 $outPath $pkgDirName
    if ($LASTEXITCODE -ne 0) { throw ("7z 返回 " + $LASTEXITCODE) }
  } finally { Pop-Location }
} else {
  Say ("压缩中（zip）：{0}" -f (Split-Path -Leaf $outPath)) White
  Compress-Archive -LiteralPath $dest -DestinationPath $outPath -CompressionLevel Optimal
}

# ---------------------------------------------------------------- 5. 结果

$size = (Get-Item -LiteralPath $outPath).Length
$count = (Get-ChildItem -LiteralPath $dest -Recurse -Force -File).Count

if (-not $KeepStaging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }

Say ''
Say '========================================' Cyan
Say ("  完成：{0}" -f $outPath) Green
Say ("  {0} 个文件 · {1:N1} MB · 顶层目录 {2}\" -f $count, ($size / 1MB), $pkgDirName) Gray
Say '========================================' Cyan
Say ''
Say '解压后直接双击 启动服务.exe 即可，data\ 会在首次启动时自动生成。' DarkGray
Say ''
