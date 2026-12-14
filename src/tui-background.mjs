import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";

const maxBytes = 20 * 1024 * 1024;
const maxPixels = 24_000_000;
const maxSide = 8192;
export const imageBrightness = [10, 18, 28, 40];
const formats = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".bmp": "bmp" };
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export function isImagePath(file) {
  return Object.hasOwn(formats, extname(file).toLowerCase());
}

function imageError(code, message) {
  return Object.assign(new Error(message), { code });
}

export async function localImagePath(workspace, input) {
  const file = resolve(workspace, input.trim());
  if (!isImagePath(file)) throw new Error("请选择本地 PNG、JPG 或 BMP 文件。");
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new Error("找不到背景图片。");
  return file;
}

function sourceSize(data, type) {
  if (
    type === "png" &&
    data.length >= 24 &&
    data.subarray(0, 8).equals(pngMagic) &&
    data.toString("ascii", 12, 16) === "IHDR"
  ) {
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  if (type === "bmp" && data.length >= 26 && data.toString("ascii", 0, 2) === "BM") {
    return data.readUInt32LE(14) === 12
      ? [data.readUInt16LE(18), data.readUInt16LE(20)]
      : [data.readInt32LE(18), Math.abs(data.readInt32LE(22))];
  }
  if (type === "jpeg" && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 3 < data.length && data[i] === 0xff) {
      while (data[i] === 0xff) i++;
      const marker = data[i++];
      if (marker === 0xda || marker === 0xd9 || i + 2 > data.length) break;
      const size = data.readUInt16BE(i);
      if (size < 2 || i + size > data.length) break;
      if (sof.has(marker) && size >= 8) return [data.readUInt16BE(i + 5), data.readUInt16BE(i + 3)];
      i += size;
    }
  }
  throw imageError("IMAGE_FORMAT", "背景图片格式无效或文件已损坏。");
}

async function checkImage(file, signal) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!handle) throw imageError("IMAGE_MISSING", "找不到背景图片。");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw imageError("IMAGE_MISSING", "找不到背景图片。");
    if (info.size > maxBytes) throw imageError("IMAGE_SIZE", "背景图片超过 20 MiB。");
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const [width, height] = sourceSize(data.subarray(0, offset), formats[extname(file).toLowerCase()]);
    if (width < 1 || height < 1 || width > maxSide || height > maxSide || width * height > maxPixels) {
      throw imageError("IMAGE_DIMENSIONS", "背景图片尺寸过大，最多 8192 像素边长和 2400 万像素。");
    }
    return [width, height];
  } finally {
    await handle.close();
  }
}

// The command is constant. All user data reaches the typed parameters through stdin JSON.
const powershell = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Drawing
& {
  param([string]$File, [int]$Width, [int]$Height, [ValidateSet(3, 4)][int]$Channels)
  if ($Width -lt 1 -or $Width -gt 240 -or $Height -lt 1 -or $Height -gt 240) { throw 'Invalid target size' }
  $image = [Drawing.Image]::FromFile($File)
  try {
    if ($image.Width -gt 8192 -or $image.Height -gt 8192 -or ([long]$image.Width * $image.Height) -gt 24000000) {
      throw 'Source exceeds size limit'
    }
    $bitmap = [Drawing.Bitmap]::new($Width, $Height)
    try {
      $graphics = [Drawing.Graphics]::FromImage($bitmap)
      try {
        if ($Channels -eq 4) {
          $graphics.Clear([Drawing.Color]::Transparent)
          $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
        } else {
          $graphics.Clear([Drawing.Color]::Black)
        }
        if ($Channels -eq 4 -and $image.Width -eq $Width -and $image.Height -eq $Height) {
          $graphics.DrawImageUnscaled($image, 0, 0)
        } else {
          $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          if ($Channels -eq 4) {
            $attributes = [Drawing.Imaging.ImageAttributes]::new()
            try {
              $attributes.SetWrapMode([Drawing.Drawing2D.WrapMode]::TileFlipXY)
              $target = [Drawing.Rectangle]::new(0, 0, $Width, $Height)
              $graphics.DrawImage($image, $target, 0, 0, $image.Width, $image.Height, [Drawing.GraphicsUnit]::Pixel, $attributes)
            } finally { $attributes.Dispose() }
          } else {
            $graphics.DrawImage($image, 0, 0, $Width, $Height)
          }
        }
      } finally { $graphics.Dispose() }
      $bytes = [byte[]]::new($Width * $Height * $Channels)
      $index = 0
      for ($y = 0; $y -lt $Height; $y++) {
        for ($x = 0; $x -lt $Width; $x++) {
          $pixel = $bitmap.GetPixel($x, $y)
          $bytes[$index++] = $pixel.R
          $bytes[$index++] = $pixel.G
          $bytes[$index++] = $pixel.B
          if ($Channels -eq 4) { $bytes[$index++] = $pixel.A }
        }
      }
      [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
    } finally { $bitmap.Dispose() }
  } finally { $image.Dispose() }
} -File $data.file -Width $data.width -Height $data.height -Channels $data.channels
`,
  "utf16le",
).toString("base64");

const pillow = `import sys
from PIL import Image
with Image.open(sys.argv[1]) as image:
    if max(image.size) > 8192 or image.width * image.height > 24000000:
        raise ValueError("Source exceeds size limit")
    pixels = image.convert(sys.argv[4]).resize((int(sys.argv[2]), int(sys.argv[3])), Image.Resampling.BILINEAR)
    sys.stdout.buffer.write(pixels.tobytes())
`;

function decode(program, args, signal, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      args,
      {
        encoding: "buffer",
        timeout: 5500,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        signal,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function samplePixels(file, width, height, channels, signal) {
  const alpha = channels === 4;
  const pixelFormat = alpha ? "rgba" : "rgb24";
  const scale = `scale=${width}:${height}`;
  const attempts =
    process.platform === "win32"
      ? [
          [
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-EncodedCommand", powershell],
            JSON.stringify({ file, width, height, channels }),
          ],
        ]
      : [
          [
            "ffmpeg",
            [
              "-loglevel",
              "error",
              "-nostdin",
              "-max_pixels",
              String(maxPixels),
              "-protocol_whitelist",
              "file,pipe",
              "-i",
              file,
              "-frames:v",
              "1",
              "-vf",
              alpha ? `format=rgba,${scale}` : scale,
              "-f",
              "rawvideo",
              "-pix_fmt",
              pixelFormat,
              "-threads",
              "1",
              "pipe:1",
            ],
          ],
          [
            "magick",
            [
              "-limit",
              "area",
              "24MP",
              `${file}[0]`,
              ...(alpha ? ["-alpha", "on"] : []),
              "-resize",
              `${width}x${height}!`,
              ...(!alpha ? ["-alpha", "remove"] : []),
              "-depth",
              "8",
              alpha ? "rgba:-" : "rgb:-",
            ],
          ],
          ["python3", ["-c", pillow, file, String(width), String(height), alpha ? "RGBA" : "RGB"]],
        ];
  for (const [program, args, input] of attempts) {
    signal?.throwIfAborted();
    try {
      const result = await decode(program, args, signal, input);
      if (result.length === width * height * channels) return result;
    } catch {
      signal?.throwIfAborted();
    }
  }
  throw imageError(
    "IMAGE_DECODE",
    process.platform === "win32"
      ? "无法用 Windows System.Drawing 读取背景图片。"
      : "无法读取背景图片。请检查 ffmpeg、ImageMagick 或带 Pillow 的 Python 3 是否可用。",
  );
}

export async function sampleImage(file, width, height, { signal } = {}) {
  await checkImage(file, signal);
  return samplePixels(file, width, height, 3, signal);
}

export async function sampleLogoImage(file, maxWidth, maxHeight, { signal } = {}) {
  const [sourceWidth, sourceHeight] = await checkImage(file, signal);
  const scale = Math.min(1, maxWidth / sourceWidth, maxHeight / sourceHeight);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  return { width, height, pixels: await samplePixels(file, width, height, 4, signal) };
}

function darken(bytes, brightness) {
  const colors = new Uint32Array(bytes.length / 3);
  for (let i = 0; i < colors.length; i++) {
    const offset = i * 3;
    const channel = (index) => Math.round((bytes[offset + index] * brightness) / 100);
    colors[i] = (channel(0) << 16) | (channel(1) << 8) | channel(2);
  }
  return colors;
}

export function backgroundCache(workspace, redraw, sample = sampleImage) {
  let entry;
  return {
    read({ imageFile, brightness, theme }, columns, rows) {
      if (!imageFile) {
        entry?.controller.abort();
        entry = undefined;
        return {};
      }
      if (columns < 27 || rows < 13 || theme === "transparent") return {};
      if (theme === "minimal-ansi") return { notice: "ANSI 兼容主题使用纯色背景。" };
      const width = Math.min(240, columns);
      const height = Math.min(240, rows * 2);
      const key = JSON.stringify([imageFile, brightness, columns, rows]);
      if (entry?.key === key) return entry;
      entry?.controller.abort();
      const controller = new AbortController();
      const current = { key, controller };
      entry = current;
      void localImagePath(workspace, imageFile)
        .then((file) => sample(file, width, height, { signal: controller.signal }))
        .then((bytes) => {
          current.image = { width, height, colors: darken(bytes, brightness) };
        })
        .catch((error) => {
          current.notice = error.message;
        })
        .finally(() => {
          if (!controller.signal.aborted) redraw();
        });
      return current;
    },
    close() {
      entry?.controller.abort();
    },
  };
}

export function terminalBackgroundSnippet(file, brightness) {
  return JSON.stringify(
    {
      backgroundImage: file,
      backgroundImageOpacity: brightness / 100,
      backgroundImageStretchMode: "uniformToFill",
    },
    null,
    2,
  );
}
