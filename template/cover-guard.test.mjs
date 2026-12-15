import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { assertSiteCovers, COVER_MAX_BYTES } from "./cover-guard.mjs";

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "cover-guard-"));
  const site = path.join(root, "sites", "ishuu");
  await mkdir(site, { recursive: true });
  return { root, site };
}

test("missing amazonLinks cover fails the build guard", async () => {
  const { root } = await fixture();
  try {
    await assert.rejects(
      () => assertSiteCovers(root, "ishuu", [{ cover: "book-cover.jpg" }]),
      /amazonLinks cover is missing: sites\/ishuu\/book-cover\.jpg/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("amazonLinks cover of 1000000 bytes or more fails the build guard", async () => {
  const { root, site } = await fixture();
  const file = path.join(site, "book-cover.jpg");
  const handle = await open(file, "w");
  try {
    await handle.truncate(COVER_MAX_BYTES);
  } finally {
    await handle.close();
  }
  try {
    await assert.rejects(
      () => assertSiteCovers(root, "ishuu", [{ cover: "book-cover.jpg" }]),
      /must be a file under 1000000 bytes: sites\/ishuu\/book-cover\.jpg \(1000000 bytes\)/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("amazonLinks cover under 1000000 bytes passes the build guard", async () => {
  const { root, site } = await fixture();
  await writeFile(path.join(site, "book-cover.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  try {
    await assertSiteCovers(root, "ishuu", [{ cover: "book-cover.jpg" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
