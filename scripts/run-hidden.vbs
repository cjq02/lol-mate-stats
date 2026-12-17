' Run a console program with no visible window.
' Used by scripts\restart-panel.ps1 so background starts stay hidden.
Option Explicit
Dim sh, i, a, cmd, rc
Set sh = CreateObject("WScript.Shell")
cmd = ""
For i = 0 To WScript.Arguments.Count - 1
  a = WScript.Arguments(i)
  If InStr(a, " ") > 0 Then a = """" & a & """"
  If Len(cmd) > 0 Then cmd = cmd & " "
  cmd = cmd & a
Next
If Len(cmd) = 0 Then WScript.Quit 2
rc = sh.Run(cmd, 0, True)
WScript.Quit rc
