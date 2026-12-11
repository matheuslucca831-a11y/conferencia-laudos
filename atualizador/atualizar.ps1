# Atualiza a extensao "Conferencia de Laudos x Fechamento" a partir do GitHub (repositorio publico).
# Roda escondido pelo Agendador de Tarefas a cada 15 min (via conhost --headless, sem abrir janela).
# Nao precisa de Git instalado. Uso manual: powershell -ExecutionPolicy Bypass -File atualizar.ps1 [-Instalar]
param([switch]$Instalar)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # sem a barra "gravando ... bytes" (e o download fica bem mais rapido)
$repo    = 'matheuslucca831-a11y/conferencia-laudos'
$ramo    = 'main'
$tarefa  = 'Conferencia de Laudos - atualizar'
$destino = Split-Path -Parent $PSScriptRoot          # a pasta da extensao (o atualizador fica dentro dela)
$log     = Join-Path $env:TEMP 'conferencia-laudos-atualizacao.log'
function Log($t) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $t" | Out-File -Append -Encoding utf8 $log }

# tarefa agendada: cria (com -Instalar) ou conserta a antiga, que abria a janela preta do PowerShell
try {
  $t = Get-ScheduledTask -TaskName $tarefa -ErrorAction SilentlyContinue
  # sem .vbs: alguns antivirus bloqueiam script VBS abrindo o PowerShell ("Permissao negada", 800A0046).
  # conhost --headless roda o PowerShell sem criar janela (Windows 10/11).
  if ($Instalar -or ($t -and $t.Actions[0].Execute -notmatch 'conhost')) {
    $arg  = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '"'
    $acao = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg
    $gat  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
    $conf = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries
    Register-ScheduledTask -TaskName $tarefa -Action $acao -Trigger $gat -Settings $conf -Force | Out-Null
    Log 'tarefa agendada registrada (oculta, a cada 15 min)'
  }
} catch { Log "erro ao registrar a tarefa: $($_.Exception.Message)" }

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $local  = (Get-Content (Join-Path $destino 'manifest.json') -Raw | ConvertFrom-Json).version
  $remoto = (Invoke-RestMethod "https://raw.githubusercontent.com/$repo/$ramo/manifest.json?t=$(Get-Random)" -UseBasicParsing).version
  if (-not $remoto -or $remoto -eq $local) { exit 0 }
  Log "versao nova: $local -> $remoto"
  $tmp = Join-Path $env:TEMP ('conferencia-laudos-' + [guid]::NewGuid())
  New-Item -ItemType Directory $tmp | Out-Null
  $zip = Join-Path $tmp 'ext.zip'
  Invoke-WebRequest "https://codeload.github.com/$repo/zip/refs/heads/$ramo" -OutFile $zip -UseBasicParsing
  Expand-Archive $zip -DestinationPath $tmp -Force
  $origem = Get-ChildItem $tmp -Directory | Select-Object -First 1
  if (-not (Test-Path (Join-Path $origem.FullName 'manifest.json'))) { throw 'zip sem manifest.json' }
  # copia tudo por cima (manifest.json por ultimo: a extensao so percebe a versao nova quando tudo ja chegou)
  robocopy $origem.FullName $destino /E /XF manifest.json /NFL /NDL /NJH /NJS /NP | Out-Null
  Copy-Item (Join-Path $origem.FullName 'manifest.json') (Join-Path $destino 'manifest.json') -Force
  Remove-Item $tmp -Recurse -Force
  Log "atualizado para $remoto"
} catch { Log "erro: $($_.Exception.Message)" }
