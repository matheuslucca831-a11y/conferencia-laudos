' Roda o atualizar.ps1 sem abrir nenhuma janela (usado pela tarefa agendada).
Set sh = CreateObject("WScript.Shell")
pasta = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & pasta & "atualizar.ps1""", 0, False
