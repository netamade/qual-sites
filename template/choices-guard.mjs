import { readFile } from "node:fs/promises";
import path from "node:path";

// サイトの規定択数（choiceCount）と違う択一問題が data.js に混ざっていたらビルドを止める。
// options が空配列・未定義の問題は記述式として扱い、対象外にする。
// data.js が無い、または questions が空（未投入）のサイトは検証しない。
export async function assertChoiceCounts(rootDir, slug, choiceCount) {
  if (!Number.isInteger(choiceCount) || choiceCount < 2) return;
  const file = path.resolve(rootDir, "sites", slug, "data.js");
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }
  const questions = Array.isArray(data?.questions) ? data.questions : [];
  const bad = [];
  for (const q of questions) {
    if (!Array.isArray(q?.options) || q.options.length === 0) continue;
    if (q.options.length !== choiceCount) bad.push(q.id ?? "(no id)");
  }
  if (bad.length) {
    throw new Error(
      slug + ": " + bad.length + " question(s) do not have " + choiceCount +
      " options: " + bad.slice(0, 10).join(", ") + (bad.length > 10 ? ", ..." : "")
    );
  }
}
