import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { assertChoiceCounts } from "./choices-guard.mjs";

async function fixture(questions) {
  const root = await mkdtemp(path.join(tmpdir(), "choices-guard-"));
  const site = path.join(root, "sites", "gyosei");
  await mkdir(site, { recursive: true });
  await writeFile(path.join(site, "data.js"), JSON.stringify({ questions }));
  return root;
}

test("question with wrong option count fails the guard", async () => {
  const root = await fixture([
    { id: "Q1", options: ["a", "b", "c", "d", "e"] },
    { id: "Q2", options: ["a", "b", "c", "d"] }
  ]);
  try {
    await assert.rejects(
      () => assertChoiceCounts(root, "gyosei", 5),
      /gyosei: 1 question\(s\) do not have 5 options: Q2/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("all questions matching the count pass, descriptive questions are skipped", async () => {
  const root = await fixture([
    { id: "Q1", options: ["a", "b", "c", "d", "e"] },
    { id: "Q2", options: [] },
    { id: "Q3" }
  ]);
  try {
    await assertChoiceCounts(root, "gyosei", 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing data.js passes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "choices-guard-"));
  try {
    await assertChoiceCounts(root, "gyosei", 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
