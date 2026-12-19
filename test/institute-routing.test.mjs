import test from "node:test";
import assert from "node:assert/strict";
import {
  parseInstituteCode,
  parseInstitutePrefix,
  resolveInstituteSelection,
} from "../netlify/functions/lib/institute-routing.mjs";

const institutes = {
  ABC: "ABC Coaching Institute",
  NIS: "Narayana International School",
  DBIT: "Don Bosco Institute of Technology",
};

test("an unmapped number links to a typed college code, which is removed from the question", () => {
  assert.deepEqual(
    resolveInstituteSelection("nis What are the class timings?", institutes, null, null),
    { code: "NIS", question: "What are the class timings?", linked: true, blockedCode: null },
  );
});

test("selects a college code anywhere in a message and removes only that code", () => {
  assert.deepEqual(
    parseInstituteCode("Hi, dbit, what are the fees?", institutes),
    { code: "DBIT", question: "Hi, what are the fees?" },
  );
});

test("accepts a code-only message to link an unmapped number", () => {
  assert.deepEqual(parseInstitutePrefix("ABC", institutes), { code: "ABC", question: "" });
  assert.deepEqual(
    resolveInstituteSelection("NIS", institutes, null, null),
    { code: "NIS", question: "", linked: true, blockedCode: null },
  );
});

test("uses the sender's stored mapping when a message has no code", () => {
  assert.deepEqual(
    resolveInstituteSelection("What is the fee?", institutes, { code: "ABC", source: "QR" }, null),
    { code: "ABC", question: "What is the fee?", linked: false, blockedCode: null },
  );
});

test("typing another college's code never switches a mapped number", () => {
  assert.deepEqual(
    resolveInstituteSelection("NIS fees please", institutes, { code: "ABC", source: "direct" }, null),
    { code: "ABC", question: "NIS fees please", linked: false, blockedCode: "NIS" },
  );
});

test("typing the mapped college's own code just strips it", () => {
  assert.deepEqual(
    resolveInstituteSelection("abc fees please", institutes, { code: "ABC", source: "direct" }, null),
    { code: "ABC", question: "fees please", linked: false, blockedCode: null },
  );
});

test("requires a code for an unknown sender or unknown institute code", () => {
  assert.equal(resolveInstituteSelection("What is the fee?", institutes, null, null), null);
  assert.equal(parseInstitutePrefix("XYZ What is the fee?", institutes), null);
});

test("never links from a voice transcript (allowLinking false)", () => {
  assert.equal(resolveInstituteSelection("DBIT fees", institutes, null, null, { allowLinking: false }), null);
});

test("the business number's college applies when the sender has no admin mapping", () => {
  assert.deepEqual(
    resolveInstituteSelection("fees please", institutes, null, "NIS"),
    { code: "NIS", question: "fees please", linked: false, blockedCode: null },
  );
  assert.deepEqual(
    resolveInstituteSelection("fees please", institutes, { code: "ABC", source: "QR" }, "NIS"),
    { code: "NIS", question: "fees please", linked: false, blockedCode: null },
  );
});

test("an admin mapping wins over the business number and over typed codes", () => {
  const admin = { code: "DBIT", source: "admin" };
  assert.deepEqual(
    resolveInstituteSelection("fees please", institutes, admin, "NIS"),
    { code: "DBIT", question: "fees please", linked: false, blockedCode: null },
  );
  assert.equal(resolveInstituteSelection("ABC admissions", institutes, admin, "NIS").code, "DBIT");
  assert.equal(resolveInstituteSelection("ABC admissions", institutes, admin, "NIS").blockedCode, "ABC");
});
