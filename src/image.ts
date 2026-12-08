import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOk } from "./exec.js";

export interface ImageStats {
  width: number;
  height: number;
  /** Mean luma of a 32x32 downsample, 0–255. */
  meanLuma: number;
  /** Share of downsampled pixels brighter than near-black, 0–1. */
  litFraction: number;
}

/**
 * Measures how lit a screenshot is, using only macOS's built-in `sips`
 * (downsample to a small BMP, then read the pixels). Used to check that a
 * display is actually showing content, not just that a PNG was written.
 */
export async function imageStats(pngPath: string): Promise<ImageStats> {
  const dir = await mkdtemp(join(tmpdir(), "duobridge-"));
  try {
    const sizeOut = await runOk("sips", ["-g", "pixelWidth", "-g", "pixelHeight", pngPath]);
    const width = Number(sizeOut.stdout.match(/pixelWidth: (\d+)/)?.[1] ?? 0);
    const height = Number(sizeOut.stdout.match(/pixelHeight: (\d+)/)?.[1] ?? 0);
    const bmp = join(dir, "s.bmp");
    await runOk("sips", ["-z", "32", "32", "-s", "format", "bmp", pngPath, "--out", bmp]);
    const buf = await readFile(bmp);
    const offset = buf.readUInt32LE(10);
    const w = buf.readInt32LE(18);
    const h = Math.abs(buf.readInt32LE(22));
    const bytesPerPixel = buf.readUInt16LE(28) / 8;
    const rowSize = Math.ceil((w * bytesPerPixel) / 4) * 4;
    let sum = 0;
    let lit = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = offset + y * rowSize + x * bytesPerPixel;
        const b = buf[p];
        const g = buf[p + 1];
        const r = buf[p + 2];
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        sum += luma;
        if (luma > 12) lit++;
      }
    }
    return { width, height, meanLuma: sum / (w * h), litFraction: lit / (w * h) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A display counts as showing content when a meaningful share of it is not black. */
export const looksLit = (s: ImageStats) => s.litFraction > 0.05;
