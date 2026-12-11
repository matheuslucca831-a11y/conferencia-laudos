@echo off
chcp 65001 >nul
REM Liga a atualizacao automatica da extensao neste computador (a cada 15 minutos, escondido).
REM Rode UMA vez, com dois cliques. Para desligar: desinstalar-atualizacao.bat
set "SCRIPT=%~dp0atualizar.ps1"
schtasks /Create /F /TN "Conferencia de Laudos - atualizar" /SC MINUTE /MO 15 /TR "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"%SCRIPT%\"" >nul
if errorlevel 1 (
  echo Nao consegui criar a tarefa agendada.
) else (
  echo Atualizacao automatica ligada: a cada 15 minutos o computador busca a versao nova no GitHub.
  echo Buscando agora...
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%"
  echo Pronto. Pode fechar esta janela.
)
pause
