param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("snapshot", "focus", "makePopup", "daemon")]
  [string]$Action,
  [string]$Hwnd = "",
  [int]$OwnPid = 0
)

[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class Win32Bridge {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    public struct MONITORINFO {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("dwmapi.dll")]
    public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    public static string MakeFramelessPopup(long hwndVal) {
        IntPtr hWnd = new IntPtr(hwndVal);
        if (hWnd == IntPtr.Zero) return "0x0";
        int curStyle = GetWindowLong(hWnd, -16);
        int nextStyle = (curStyle & ~0x00CF0000) | unchecked((int)0x80000000) | 0x04000000;
        SetWindowLong(hWnd, -16, nextStyle);

        int curEx = GetWindowLong(hWnd, -20);
        int nextEx = (curEx & ~0x00040300) | 0x00000080;
        SetWindowLong(hWnd, -20, nextEx);

        int dontRound = 1;
        try { DwmSetWindowAttribute(hWnd, 33, ref dontRound, 4); } catch {}

        SetWindowPos(hWnd, IntPtr.Zero, 0, 0, 0, 0, 0x0037);
        int finalStyle = GetWindowLong(hWnd, -16);
        return string.Format("0x{0:X8}", finalStyle);
    }

    public static bool IsFullscreenForeground(int ownPid) {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return false;
        uint pid;
        GetWindowThreadProcessId(fg, out pid);
        if (pid == 0 || (ownPid > 0 && pid == (uint)ownPid)) return false;
        string procName = "";
        try { procName = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch {}
        if (procName == "explorer" || procName == "shellexperiencehost" || procName == "searchhost" || procName == "electron") {
            return false;
        }
        RECT r;
        if (!GetWindowRect(fg, out r)) return false;
        IntPtr mon = MonitorFromWindow(fg, 2);
        if (mon == IntPtr.Zero) return false;
        MONITORINFO mi = new MONITORINFO();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
        if (!GetMonitorInfo(mon, ref mi)) return false;
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        int mw = mi.rcMonitor.Right - mi.rcMonitor.Left;
        int mh = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
        return w >= mw - 2 && h >= mh - 2 && r.Left <= mi.rcMonitor.Left + 2 && r.Top <= mi.rcMonitor.Top + 2;
    }

    public static void FocusWindow(long hwndVal) {
        IntPtr hWnd = new IntPtr(hwndVal);
        if (hWnd == IntPtr.Zero) return;
        if (IsIconic(hWnd)) {
            ShowWindow(hWnd, 9); // SW_RESTORE
        }
        IntPtr fg = GetForegroundWindow();
        uint dummy;
        uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
        uint curThread = GetCurrentThreadId();
        if (fgThread != 0 && fgThread != curThread) {
            AttachThreadInput(curThread, fgThread, true);
        }
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        BringWindowToTop(hWnd);
        SetForegroundWindow(hWnd);
        if (fgThread != 0 && fgThread != curThread) {
            AttachThreadInput(curThread, fgThread, false);
        }
    }

    public class WinItem {
        public string hwnd;
        public uint pid;
        public string processName;
        public string title;
    }

    public static List<WinItem> ListAgentWindows(int ownPid) {
        var list = new List<WinItem>();
        var procCache = new Dictionary<uint, string>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (ownPid > 0 && pid == (uint)ownPid) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString();
            string pName;
            if (!procCache.TryGetValue(pid, out pName)) {
                try { pName = Process.GetProcessById((int)pid).ProcessName; } catch { pName = ""; }
                procCache[pid] = pName;
            }
            string lowProc = pName.ToLowerInvariant();
            string lowTitle = title.ToLowerInvariant();
            bool match = lowProc.Contains("claude") || lowProc.Contains("codex") || lowProc.Contains("antigravity") ||
                         lowProc.Contains("windowsterminal") || lowProc.Contains("code") ||
                         lowTitle.Contains("claude") || lowTitle.Contains("codex") || lowTitle.Contains("antigravity");
            if (match && !lowTitle.Contains("agent flyout")) {
                list.Add(new WinItem {
                    hwnd = hWnd.ToInt64().ToString(),
                    pid = pid,
                    processName = pName,
                    title = title
                });
            }
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@

function Invoke-BridgeCommand {
    param([string]$Cmd, [string]$TargetHwnd, [int]$SelfPid)
    if ($Cmd -eq "snapshot") {
        $result = @{
            fullscreen = [Win32Bridge]::IsFullscreenForeground($SelfPid)
            windows = [Win32Bridge]::ListAgentWindows($SelfPid)
        }
        return ($result | ConvertTo-Json -Depth 3 -Compress)
    } elseif ($Cmd -eq "focus") {
        if ($TargetHwnd -match '^\d+$') {
            [Win32Bridge]::FocusWindow([long]$TargetHwnd)
            return '{"ok":true}'
        }
        return '{"ok":false,"error":"invalid hwnd"}'
    } elseif ($Cmd -eq "makePopup") {
        if ($TargetHwnd -match '^\d+$') {
            $st = [Win32Bridge]::MakeFramelessPopup([long]$TargetHwnd)
            return ('{"ok":true,"style":' + ($st | ConvertTo-Json -Compress) + '}')
        }
        return '{"ok":false,"error":"invalid hwnd"}'
    }
    return '{"ok":false,"error":"unknown action"}'
}

if ($Action -eq "daemon") {
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        try {
            $req = $trimmed | ConvertFrom-Json
            $reqId = $req.id
            $resJson = Invoke-BridgeCommand -Cmd ([string]$req.action) -TargetHwnd ([string]$req.hwnd) -SelfPid $OwnPid
            if ($null -ne $reqId) {
                $wrapped = '{"id":' + ($reqId | ConvertTo-Json -Compress) + ',"data":' + $resJson + '}'
                [Console]::Out.WriteLine($wrapped)
            } else {
                [Console]::Out.WriteLine($resJson)
            }
            [Console]::Out.Flush()
        } catch {
            $errMsg = ($_.Exception.Message | ConvertTo-Json -Compress)
            [Console]::Out.WriteLine('{"ok":false,"error":' + $errMsg + '}')
            [Console]::Out.Flush()
        }
    }
} else {
    Write-Output (Invoke-BridgeCommand -Cmd $Action -TargetHwnd $Hwnd -SelfPid $OwnPid)
}
