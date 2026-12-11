' Antigo (1.37.1). A tarefa agendada nao usa mais este arquivo; ele fica so para os
' computadores que ainda apontam para ele. Sem caixa de erro se o antivirus bloquear.
On Error Resume Next
Set sh = CreateObject("WScript.Shell")
pasta = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & pasta & "atualizar.ps1""", 0, False
