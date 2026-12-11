# Atualiza a extensao "Conferencia de Laudos x Fechamento" a partir do GitHub (repositorio publico).
# Roda escondido pelo Agendador de Tarefas (veja instalar-atualizacao.bat). Nao precisa de Git instalado.
$ErrorActionPreference = 'Stop'
$repo    = 'matheuslucca831-a11y/conferencia-laudos'
$ramo    = 'main'
$destino = Split-Path -Parent $PSScriptRoot          # a pasta da extensao (o atualizador fica dentro dela)
$log     = Join-Path $env:TEMP 'conferencia-laudos-atualizacao.log'
function Log($t) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $t" | Out-File -Append -Encoding utf8 $log }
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
