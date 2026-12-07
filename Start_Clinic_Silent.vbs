Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = appDir

If Not fso.FolderExists(appDir & "\node_modules\express") Then
  WshShell.Run "cmd /c npm install", 0, True
End If

WshShell.Run "node server.js", 0, False
WScript.Sleep 1500
WshShell.Run "http://localhost:3000", 1, False
