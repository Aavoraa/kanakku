' Runs start-server.cmd without a console window (used by the "Kannaku AI server" logon task).
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
CreateObject("WScript.Shell").Run """" & here & "\start-server.cmd""", 0, False
