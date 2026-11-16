# Read and click NATIVE Windows UI that browser automation can't touch - namely
# Chrome's passkey chooser. It is a Views bubble drawn inside the browser window,
# so it is neither a DOM element nor a CDP target: Playwright can't see it, but
# UI Automation can.
#
#   powershell -File tools/native-ui.ps1 -Focus "Login - Google Chrome"
#   powershell -File tools/native-ui.ps1 -List
#   powershell -File tools/native-ui.ps1 -Click "1Password"
#
# -Focus matters more than it looks: Chrome rejects a WebAuthn request outright
# ("The operation either timed out or was not allowed") when its window isn't the
# foreground window, so the chooser never opens at all unless the window is
# focused first.
param(
  [string]$Focus = "",
  [switch]$List,
  [string]$Window = "- Google Chrome",
  [string]$Click = "",
  [int]$TimeoutSec = 15
)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Fg {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@

$auto = [System.Windows.Automation.AutomationElement]
$true_ = [System.Windows.Automation.Condition]::TrueCondition
$children = [System.Windows.Automation.TreeScope]::Children
$descendants = [System.Windows.Automation.TreeScope]::Descendants

function Get-TopWindows { $auto::RootElement.FindAll($children, $true_) }

function Get-NamedControls($win) {
  $out = @()
  foreach ($e in $win.FindAll($descendants, $true_)) {
    if (-not [string]::IsNullOrWhiteSpace($e.Current.Name)) { $out += $e }
  }
  $out
}

if ($Focus) {
  $w = Get-TopWindows | Where-Object { $_.Current.Name -like "*$Focus*" } | Select-Object -First 1
  if (-not $w) { Write-Output "no window matching '$Focus'"; exit 1 }
  $h = [IntPtr]$w.Current.NativeWindowHandle
  [void][Fg]::ShowWindow($h, 9)   # SW_RESTORE, in case it's minimized
  # Windows refuses a foreground change requested by a process that isn't already
  # foreground - unless input has just been synthesized. Tapping ALT lifts that
  # lock, and without a real foreground window Chrome cancels the WebAuthn request.
  [Fg]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  [Fg]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  [void][Fg]::SetForegroundWindow($h)
  try { $w.SetFocus() } catch { }
  Start-Sleep -Milliseconds 400
  if ([Fg]::GetForegroundWindow() -eq $h) { Write-Output ("focused: " + $w.Current.Name); exit 0 }
  Write-Output ("FAILED to foreground '" + $w.Current.Name + "' - another window holds focus")
  exit 1
}

if ($List) {
  foreach ($w in Get-TopWindows) {
    if ($w.Current.Name -notlike "*$Window*") { continue }   # Electron apps share Chrome's window class, so filter by title
    Write-Output ("=== " + $w.Current.Name)
    foreach ($c in Get-NamedControls $w) {
      $n = $c.Current.Name
      Write-Output ("    " + ($c.Current.ControlType.ProgrammaticName -replace "ControlType.", "").PadRight(12) + " | " + $n.Substring(0, [Math]::Min(70, $n.Length)))
    }
  }
  exit 0
}

if (-not $Click) { Write-Output "pass -Focus <window>, -List, or -Click <text>"; exit 2 }

# The chooser can take a moment to appear after the page calls credentials.get.
$deadline = (Get-Date).AddSeconds($TimeoutSec)
do {
  foreach ($w in Get-TopWindows) {
    foreach ($c in Get-NamedControls $w) {
      if ($c.Current.Name -notlike "*$Click*") { continue }
      try {
        $c.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      } catch {
        try { $c.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() }
        catch { continue }   # matched something unclickable - keep looking
      }
      Write-Output ("clicked: " + $c.Current.Name)
      exit 0
    }
  }
  Start-Sleep -Milliseconds 400
} while ((Get-Date) -lt $deadline)

Write-Output ("no control matching '" + $Click + "'")
exit 1
