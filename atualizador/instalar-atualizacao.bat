@echo off
REM Liga a atualizacao automatica da extensao neste computador (a cada 15 minutos, sem abrir janela).
REM Rode UMA vez, com dois cliques. Para desligar: desinstalar-atualizacao.bat
echo Ligando a atualizacao automatica e buscando a versao nova agora...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0atualizar.ps1" -Instalar
echo.
echo Pronto: a cada 15 minutos o computador busca a versao nova no GitHub, escondido (sem janela).
echo Registro: %TEMP%\conferencia-laudos-atualizacao.log
pause
