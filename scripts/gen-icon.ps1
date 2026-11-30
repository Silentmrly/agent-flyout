param(
  [string]$OutPath = ""
)

$ErrorActionPreference = "Stop"
if (-not $OutPath) {
  $root = Split-Path -Parent $PSScriptRoot
  $OutPath = Join-Path $root "build\icon.ico"
}
$outDir = Split-Path -Parent $OutPath
if (-not (Test-Path $outDir)) {
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

Add-Type -AssemblyName System.Drawing

$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $path.AddArc($x, $y, $d, $d, 180, 90)
  $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

# Rounded squircle background with cobalt -> indigo gradient
$rect = New-Object System.Drawing.RectangleF(12, 12, 232, 232)
$squircle = New-RoundedRectPath 12 12 232 232 56
$grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  $rect,
  [System.Drawing.Color]::FromArgb(255, 37, 99, 235),
  [System.Drawing.Color]::FromArgb(255, 79, 70, 229),
  45.0
)
$g.FillPath($grad, $squircle)

# Subtle inner border highlight
$rimPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(72, 255, 255, 255), 3.0)
$g.DrawPath($rimPen, $squircle)

# Outer subtle track & progress arc (5h ring)
$outerTrackPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(65, 255, 255, 255), 14.0)
$g.DrawEllipse($outerTrackPen, 48, 48, 160, 160)

$outerArcPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 255, 255), 14.0)
$outerArcPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$outerArcPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$g.DrawArc($outerArcPen, 48, 48, 160, 160, -90, 245)

# Inner concentric ring (weekly quota ring in bright cyan/teal)
$innerTrackPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(48, 255, 255, 255), 11.0)
$g.DrawEllipse($innerTrackPen, 72, 72, 112, 112)

$innerArcPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 94, 234, 212), 11.0)
$innerArcPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$innerArcPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$g.DrawArc($innerArcPen, 72, 72, 112, 112, -90, 175)

# Central 4-point star emblem
$star = New-Object System.Drawing.Drawing2D.GraphicsPath
$star.AddBezier(128, 96, 130, 118, 138, 126, 160, 128)
$star.AddBezier(160, 128, 138, 130, 130, 138, 128, 160)
$star.AddBezier(128, 160, 126, 138, 118, 130, 96, 128)
$star.AddBezier(96, 128, 118, 126, 126, 118, 128, 96)
$star.CloseFigure()
$g.FillPath([System.Drawing.Brushes]::White, $star)

$g.Dispose()

$msPng = New-Object System.IO.MemoryStream
$bmp.Save($msPng, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $msPng.ToArray()
$msPng.Dispose()
$bmp.Dispose()

# Write Vista+ PNG-encoded ICO
$fs = [System.IO.File]::Create($OutPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([uint16]0)                   # Reserved
$bw.Write([uint16]1)                   # Type = ICO
$bw.Write([uint16]1)                   # Image count = 1
$bw.Write([byte]0)                     # Width (0 => 256)
$bw.Write([byte]0)                     # Height (0 => 256)
$bw.Write([byte]0)                     # ColorCount
$bw.Write([byte]0)                     # Reserved
$bw.Write([uint16]1)                   # Planes
$bw.Write([uint16]32)                  # BitCount
$bw.Write([uint32]$pngBytes.Length)    # BytesInRes
$bw.Write([uint32]22)                  # ImageOffset = 6 + 16
$bw.Write($pngBytes)
$bw.Flush()
$bw.Dispose()
$fs.Dispose()

Write-Output "GENERATED_ICON $OutPath ($( (Get-Item $OutPath).Length ) bytes)"
