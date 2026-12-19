// Static guard: only src/store.mjs may touch the pages/chunks tables or Vectorize, and every
// statement there that mentions pages/chunks must filter on college_id.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const srcDir = new URL("../src/", import.meta.url);
const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".mjs"));
const read = (f) => fs.readFileSync(new URL(f, srcDir), "utf8");

test("no module except store.mjs queries pages/chunks or calls Vectorize", () => {
  for (const file of files.filter((f) => f !== "store.mjs")) {
    const code = read(file);
    assert.doesNotMatch(code, /\b(FROM|INTO|UPDATE|JOIN)\s+(pages|chunks)\b/i, `${file} has SQL on pages/chunks`);
    assert.doesNotMatch(code, /VECTORIZE|\.query\(\s*vector/, `${file} uses Vectorize directly`);
  }
});

test("every pages/chunks statement in store.mjs filters on college_id", () => {
  const code = read("store.mjs");
  const literals = [...code.matchAll(/`([^`]*)`|"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? m[2]);
  const sql = literals.filter((s) => /\b(SELECT|INSERT|UPDATE|DELETE)\b/i.test(s) && /\b(pages|chunks)\b/i.test(s));
  assert.ok(sql.length >= 10, `expected to find the store's SQL, found ${sql.length}`);
  for (const statement of sql) {
    if (/^\s*INSERT INTO chunks/i.test(statement)) {
      assert.match(statement, /college_id/, "chunk insert must write college_id");
      continue;
    }
    if (/^\s*INSERT INTO pages/i.test(statement)) {
      assert.match(statement, /WHERE pages\.college_id = \?/, "page upsert must not overwrite another college's row");
      continue;
    }
    assert.match(statement, /college_id = \?/, `unscoped statement: ${statement.slice(0, 80)}`);
  }
  assert.match(code, /filter: \{ college_id: college \}/, "vector queries must filter by college_id");
  assert.match(code, /metadata: \{ college_id: college, url: item\.url \}/, "vectors must carry {college_id, url}");
});
