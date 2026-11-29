Option Explicit

' Focus-Line - silent Windows launcher
' Double-click this file (or put a shortcut in shell:startup) to start the
' desktop clothesline without a console window.

Dim fso, shell, root, electron, fallback
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = root

electron = root & "\node_modules\.bin\electron.exe"
If Not fso.FileExists(electron) Then
  electron = root & "\node_modules\electron\dist\electron.exe"
End If

If fso.FileExists(electron) Then
  ' 0 = hidden window, False = return immediately instead of waiting.
  shell.Run """" & electron & """ .", 0, False
Else
  fallback = root & "\node_modules\.bin\electron.cmd"
  If fso.FileExists(fallback) Then
    shell.Run "cmd.exe /c """ & fallback & """ .", 0, False
  Else
    MsgBox "Electron is not installed yet." & vbCrLf & vbCrLf & _
      "Please run in the project folder first:" & vbCrLf & "npm install", _
      vbExclamation, "Focus-Line"
  End If
End If

Set shell = Nothing
Set fso = Nothing
