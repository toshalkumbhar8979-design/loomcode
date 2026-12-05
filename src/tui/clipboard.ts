// Host clipboard bridge for the composer: images come from OpenTUI's native
// clipboard service, files from Windows Explorer's FileDropList fallback.
import { execFile } from "node:child_process";
import { createHostClipboard } from "@opentui/core";
import {
  attachmentsFromPaths,
  attachmentsFromPastedText,
  saveImageAttachment,
} from "../core/attachments.js";

let host: any = null;
let hostFailed = false;
let testImageReader: (() => Promise<any | null>) | null = null;

function service() {
  if (hostFailed) return null;
  if (!host) {
    try {
      host = createHostClipboard({ timeoutMs: 2500, maxReadBytes: 16 * 1024 * 1024 });
    } catch {
      hostFailed = true;
      return null;
    }
  }
  return host;
}

function disabled(): boolean {
  return !!process.env.LOOM_NO_CLIPBOARD;
}

export function setClipboardImageReaderForTest(fn: (() => Promise<any | null>) | null) {
  testImageReader = fn;
}

function windowsClipboardImage(): Promise<any | null> {
  return new Promise((resolve) => {
    const script = `
$ErrorActionPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$data=[Windows.Forms.Clipboard]::GetDataObject()
$bytes=$null
if ($data -and $data.GetDataPresent('PNG')) {
  $v=$data.GetData('PNG')
  if ($v -is [byte[]]) { $bytes=$v }
  elseif ($v -is [IO.Stream]) { $ms=New-Object IO.MemoryStream; $v.CopyTo($ms); $bytes=$ms.ToArray() }
}
if (-not $bytes) {
  $img=[Windows.Forms.Clipboard]::GetImage()
  if ($img) { $ms=New-Object IO.MemoryStream; $img.Save($ms,[Drawing.Imaging.ImageFormat]::Png); $bytes=$ms.ToArray() }
}
if ($bytes -and $bytes.Length -gt 9500000) {
  $in=New-Object IO.MemoryStream
  $in.Write($bytes,0,$bytes.Length)
  $in.Position=0
  $src=[Drawing.Image]::FromStream($in)
  $scale=[Math]::Min(1.0, 2560.0 / [Math]::Max($src.Width,$src.Height))
  if ($scale -lt 1.0) {
    $w=[int]($src.Width * $scale)
    $h=[int]($src.Height * $scale)
    $bmp=New-Object Drawing.Bitmap($w,$h)
    $g=[Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($src,0,0,$w,$h)
    $out=New-Object IO.MemoryStream
    $bmp.Save($out,[Drawing.Imaging.ImageFormat]::Png)
    $bytes=$out.ToArray()
  }
}
if ($bytes) { [Convert]::ToBase64String($bytes) }
`;
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Sta", "-Command", script],
      { timeout: 8000, windowsHide: true, maxBuffer: 48 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const bytes = Buffer.from(String(stdout).trim(), "base64");
          if (!bytes.length) return resolve(null);
          resolve(saveImageAttachment(bytes, "image/png", "pasted-image"));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

export async function readClipboardImageAttachment(): Promise<any | null> {
  if (testImageReader) return testImageReader();
  if (disabled()) return null;
  const clip = service();
  if (!clip) return process.platform === "win32" ? windowsClipboardImage() : null;
  try {
    const res = await clip.read({ preferredTypes: ["image/png", "image/jpeg", "image/webp"] });
    if (res.status === "read" && res.representation) {
      const mime = String(res.representation.mimeType || "").toLowerCase();
      if (mime.startsWith("image/")) {
        const saved = saveImageAttachment(res.representation.bytes, mime, "pasted-image");
        if (saved) return saved;
      }
    }
  } catch {}
  return process.platform === "win32" ? windowsClipboardImage() : null;
}

function windowsFileDropList(): Promise<string[]> {
  return new Promise((resolve) => {
    const cmd = "Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }";
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", cmd],
      { timeout: 2500, windowsHide: true, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err && !stdout) return resolve([]);
        const files = String(stdout || "")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        resolve(files);
      },
    );
  });
}

export async function readClipboardFiles(): Promise<any[]> {
  if (disabled() || process.platform !== "win32") return [];
  const files = await windowsFileDropList();
  return files.length ? attachmentsFromPaths(files) : [];
}

export function attachmentsFromText(text: string): any[] {
  return attachmentsFromPastedText(text);
}
