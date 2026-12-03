import { open } from "node:fs/promises";

/** The image types Spencer shows inline and hands to a vision model. */
export type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** The image type of `bytes` from its magic number (never from a file name), or undefined. */
export function sniffImageType(bytes: Uint8Array): ImageMimeType | undefined {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return undefined;
}

/**
 * Reads the file at `path` when it is a PNG, JPEG, GIF or WebP image of at most `maxBytes`. Returns undefined for any
 * other file, a larger one, or one that is missing.
 */
export async function readImageFile(path: string, maxBytes: number): Promise<{ mimeType: ImageMimeType; bytes: Buffer } | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const bytes = await handle.readFile();
    if (bytes.length > maxBytes) return undefined;
    const mimeType = sniffImageType(bytes);
    return mimeType ? { mimeType, bytes } : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}
