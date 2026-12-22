Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = fso.BuildPath(dir, "node_modules\electron\dist\electron.exe")

If Not fso.FileExists(electronExe) Then
  MsgBox "Electron binary not found. Please run pnpm install first.", 16, "Agent Flyout"
  WScript.Quit 1
End If

' Cleanly terminate any previously running Agent Flyout instance so rebuilds take effect.
' The image filter matters: after a crash the recorded PID may belong to some other program by now.
userProfile = shell.ExpandEnvironmentStrings("%USERPROFILE%")
hubJson = fso.BuildPath(userProfile, ".agent-flyout\hub.json")
If fso.FileExists(hubJson) Then
  On Error Resume Next
  Set ts = fso.OpenTextFile(hubJson, 1)
  content = ts.ReadAll
  ts.Close
  Set re = New RegExp
  re.Pattern = """pid""\s*:\s*(\d+)"
  Set matches = re.Execute(content)
  If matches.Count > 0 Then
    oldPid = matches(0).SubMatches(0)
    If IsNumeric(oldPid) Then
      shell.Run "taskkill /F /FI ""PID eq " & oldPid & """ /FI ""IMAGENAME eq electron.exe""", 0, True
      WScript.Sleep 350
    End If
  End If
  On Error GoTo 0
End If

shell.CurrentDirectory = dir
shell.Run Chr(34) & electronExe & Chr(34) & " " & Chr(34) & dir & Chr(34), 0, False
