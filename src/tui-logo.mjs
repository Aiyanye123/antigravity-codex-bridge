import { statSync } from "node:fs";
import { sampleLogoImage } from "./tui-background.mjs";

const missing = "找不到徽标图片，已显示点阵徽标。";
const failures = {
  IMAGE_MISSING: missing,
  IMAGE_FORMAT: "徽标图片格式无效或文件已损坏，已显示点阵徽标。",
  IMAGE_SIZE: "徽标图片超过 20 MiB，已显示点阵徽标。",
  IMAGE_DIMENSIONS: "徽标图片尺寸过大，已显示点阵徽标。",
  IMAGE_DECODE: "无法解码徽标图片，请检查本机图片解码工具。已显示点阵徽标。",
};

export function logoCache(redraw, sample = sampleLogoImage) {
  let source;
  const sizes = new Map();

  function clear() {
    for (const entry of sizes.values()) entry.controller.abort();
    sizes.clear();
  }

  return {
    read(logo, theme, columns, rows) {
      if (!logo.imageFile || columns < 1 || rows < 1) return logo;
      if (theme === "minimal-ansi") return { ...logo, notice: "ANSI 兼容主题使用点阵徽标。" };
      const file = logo.imageFile;
      const now = performance.now();
      if (source?.file !== file || now - source.checked >= 250) {
        let info;
        try {
          info = statSync(file, { throwIfNoEntry: false });
        } catch {
          /* Treat an inaccessible path like a missing image. */
        }
        const version = info?.isFile() ? JSON.stringify([info.mtimeMs, info.size, info.ino]) : null;
        if (source?.file !== file || source.version !== version) clear();
        source = { file, version, checked: now };
      }
      if (source.version === null) return { ...logo, notice: missing };
      const width = Math.min(28, columns);
      const height = Math.min(20, rows * 2);
      const key = `${width}x${height}`;
      let entry = sizes.get(key);
      if (entry) {
        sizes.delete(key);
        sizes.set(key, entry);
        return { ...logo, raster: entry.raster, notice: entry.notice };
      }
      if (sizes.size >= 4) {
        const [oldest, removed] = sizes.entries().next().value;
        removed.controller.abort();
        sizes.delete(oldest);
      }
      const controller = new AbortController();
      entry = { controller };
      sizes.set(key, entry);
      void Promise.resolve()
        .then(() => sample(file, width, height, { signal: controller.signal }))
        .then((raster) => {
          entry.raster = raster;
        })
        .catch((error) => {
          entry.notice = failures[error.code] ?? failures.IMAGE_DECODE;
        })
        .finally(() => {
          if (!controller.signal.aborted) redraw();
        });
      return logo;
    },
    close: clear,
  };
}
