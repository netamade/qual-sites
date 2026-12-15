import { stat } from "node:fs/promises";
import path from "node:path";

// Cloudflare に載らない表紙（1MB以上）と、参照先の欠落でビルドを止める。
export const COVER_MAX_BYTES = 1_000_000;

const localCoverPath = /^(?:[\w.-]+\/)*[\w.-]+$/;

export async function assertSiteCovers(rootDir, slug, links) {
  if (!Array.isArray(links) || links.length === 0) return;
  const siteDir = path.resolve(rootDir, "sites", slug);
  for (const link of links) {
    if (!link || typeof link.cover !== "string") continue;
    const cover = link.cover.trim();
    if (cover === "") continue;
    if (!localCoverPath.test(cover)) {
      throw new Error(slug + ": amazonLinks cover is not a file under sites/" + slug + "/: " + cover);
    }
    const file = path.resolve(siteDir, cover);
    const relative = path.relative(siteDir, file);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(slug + ": amazonLinks cover escapes sites/" + slug + "/: " + cover);
    }
    let info;
    try {
      info = await stat(file);
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new Error(slug + ": amazonLinks cover is missing: sites/" + slug + "/" + cover);
      }
      throw error;
    }
    if (!info.isFile() || info.size >= COVER_MAX_BYTES) {
      const size = info.isFile() ? info.size : "not a file";
      throw new Error(
        slug + ": amazonLinks cover must be a file under " + COVER_MAX_BYTES +
        " bytes: sites/" + slug + "/" + cover + " (" + size + " bytes)"
      );
    }
  }
}
