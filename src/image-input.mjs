import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";

export const imageSizeLimit = 10 * 1024 * 1024;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function supportedImage(header) {
  return (
    header.subarray(0, 8).equals(pngSignature) ||
    (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) ||
    (header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP")
  );
}

export async function validateImagePaths(paths) {
  for (const [index, file] of paths.entries()) {
    const label = `Task not dispatched. Image ${index + 1}`;
    if (!path.isAbsolute(file) || (process.platform === "win32" && path.parse(file).root.length === 1)) {
      throw new Error(`${label} needs an absolute local path.`);
    }
    let header;
    try {
      const info = await stat(file);
      if (info.isFile() && info.size > 0 && info.size <= imageSizeLimit) {
        const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        try {
          const buffer = Buffer.alloc(12);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          header = buffer.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      throw new Error(`${label} could not be read (${error.code ?? "I/O"}).`, { cause: error });
    }
    if (!header?.length) throw new Error(`${label} must be a readable, nonempty regular file of at most 10 MiB.`);
    if (!supportedImage(header)) throw new Error(`${label} does not have a PNG, JPEG, or WebP file header.`);
  }
}
