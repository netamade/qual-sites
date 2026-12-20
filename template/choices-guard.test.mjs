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

test("missing choiceCount fails instead of skipping verification", async () => {
  const root = await fixture([{ id: "Q1", options: ["a", "b", "c", "d"] }]);
  try {
    await assert.rejects(
      () => assertChoiceCounts(root, "gyosei", undefined),
      /gyosei: choiceCount is not set/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unparseable data.js fails instead of skipping verification", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "choices-guard-"));
  const site = path.join(root, "sites", "gyosei");
  await mkdir(site, { recursive: true });
  await writeFile(path.join(site, "data.js"), "window.EXAM_DATA = {};");
  try {
    await assert.rejects(
      () => assertChoiceCounts(root, "gyosei", 5),
      /gyosei: data\.js is not valid JSON/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("every site in titles.mjs has a choiceCount", async () => {
  const { titles } = await import("./titles.mjs");
  const missing = Object.entries(titles)
    .filter(([, settings]) => !Number.isInteger(settings.choiceCount))
    .map(([slug]) => slug);
  assert.deepEqual(missing, []);
  assert.equal(Object.keys(titles).length, 16);
});
