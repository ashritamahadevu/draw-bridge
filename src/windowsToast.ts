/** Windows notifications, sent through the PowerShell that ships with Windows. No VS Code imports. */
import { spawn } from "node:child_process";
import * as path from "node:path";

const TAG = "quiz";
const GROUP = "drawbridge";
const BLOCKED_EXIT = 3;

// Text reaches the scripts through environment variables, so a file name is never run as code.
// The editor's own app id fails when it has no Start menu entry, so PowerShell's is the backup.
const SHOW_SCRIPT = `
$ErrorActionPreference = 'Stop'
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml($env:DRAWBRIDGE_TOAST_XML)
$backup = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
foreach ($id in @($env:DRAWBRIDGE_TOAST_APP, $backup)) {
  if (-not $id) { continue }
  try {
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id)
    # Windows accepts and drops the notification when the user has turned them off.
    if ($notifier.Setting -ne 'Enabled') { exit ${BLOCKED_EXIT} }
    $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
    $toast.Tag = '${TAG}'
    $toast.Group = '${GROUP}'
    $toast.ExpirationTime = [DateTimeOffset]::Now.AddMinutes(30)
    $notifier.Show($toast)
    exit 0
  } catch { $failure = $_ }
}
[Console]::Error.WriteLine($failure)
exit 1
`;

const CLEAR_SCRIPT = `
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$backup = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
foreach ($id in @($env:DRAWBRIDGE_TOAST_APP, $backup)) {
  if (-not $id) { continue }
  try { [Windows.UI.Notifications.ToastNotificationManager]::History.Remove('${TAG}', '${GROUP}', $id) } catch {}
}
exit 0
`;

// Flashes a few times, then the taskbar button stays highlighted until the window is opened.
const FLASH_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class DrawBridgeFlash {
  delegate bool EnumProc(IntPtr window, IntPtr extra);
  [StructLayout(LayoutKind.Sequential)]
  struct FlashInfo { public uint size; public IntPtr window; public uint flags; public uint count; public uint timeout; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr extra);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FlashInfo info);
  public static int Flash(uint processId, string titlePart) {
    var all = new List<IntPtr>();
    var matching = new List<IntPtr>();
    EnumWindows((window, extra) => {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      var title = new StringBuilder(512);
      if (owner == processId && IsWindowVisible(window) && GetWindowText(window, title, title.Capacity) > 0) {
        all.Add(window);
        if (titlePart.Length > 0 && title.ToString().Contains(titlePart)) matching.Add(window);
      }
      return true;
    }, IntPtr.Zero);
    var targets = matching.Count > 0 ? matching : all;
    foreach (var window in targets) {
      var info = new FlashInfo { window = window, flags = 2, count = 5, timeout = 0 };
      info.size = (uint)Marshal.SizeOf(info);
      FlashWindowEx(ref info);
    }
    return targets.Count;
  }
}
'@
if ([DrawBridgeFlash]::Flash([uint32]$env:DRAWBRIDGE_FLASH_PID, [string]$env:DRAWBRIDGE_FLASH_TITLE) -eq 0) {
  [Console]::Error.WriteLine('No editor window was found.')
  exit 1
}
exit 0
`;

export function toastXml(title: string, body: string, openUri: string): string {
  return (
    `<toast activationType="protocol" launch="${escapeXml(openUri)}">` +
    `<visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text><text>${escapeXml(body)}</text></binding></visual>` +
    "</toast>"
  );
}

/**
 * `appId` is the editor's Windows app id, so the notification shows its name and icon.
 * Returns false when the user has notifications turned off.
 */
export async function showToast(appId: string, xml: string): Promise<boolean> {
  return (await runPowerShell(SHOW_SCRIPT, { DRAWBRIDGE_TOAST_APP: appId, DRAWBRIDGE_TOAST_XML: xml })) !== BLOCKED_EXIT;
}

export async function clearToast(appId: string): Promise<void> {
  await runPowerShell(CLEAR_SCRIPT, { DRAWBRIDGE_TOAST_APP: appId });
}

/** Flashes the taskbar button of this process's window whose title contains `titlePart`, or all of its windows. */
export async function flashTaskbar(processId: number, titlePart: string): Promise<void> {
  await runPowerShell(FLASH_SCRIPT, { DRAWBRIDGE_FLASH_PID: String(processId), DRAWBRIDGE_FLASH_TITLE: titlePart });
}

function escapeXml(text: string): string {
  return text
    // Control characters are not allowed in XML, even escaped.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function runPowerShell(script: string, env: Record<string, string>): Promise<number> {
  // Windows PowerShell, not pwsh: only the built-in one can load these Windows types.
  const exe = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const child = spawn(
      exe,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...env }, timeout: 15_000 },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || code === BLOCKED_EXIT) {
        resolve(code);
      } else {
        reject(new Error(stderr.trim().slice(0, 300) || "PowerShell exited with " + code));
      }
    });
  });
}
