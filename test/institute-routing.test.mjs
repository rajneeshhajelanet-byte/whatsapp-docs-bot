import test from "node:test";
import assert from "node:assert/strict";
import { parseInstitutePrefix, resolveInstituteSelection } from "../netlify/functions/lib/institute-routing.mjs";

const institutes = {
  ABC: "ABC Coaching Institute",
  NIS: "Narayana International School",
};

test("selects a known institute code and removes it from the question", () => {
  assert.deepEqual(
    resolveInstituteSelection("nis What are the class timings?", institutes, null),
    { code: "NIS", question: "What are the class timings?", switched: true },
  );
});

test("accepts a code-only message to select or switch institute", () => {
  assert.deepEqual(parseInstitutePrefix("ABC", institutes), {
    code: "ABC",
    question: "",
  });
  assert.deepEqual(
    resolveInstituteSelection("NIS", institutes, "ABC"),
    { code: "NIS", question: "", switched: true },
  );
});

test("uses a sender's existing institute when a message has no code", () => {
  assert.deepEqual(
    resolveInstituteSelection("What is the fee?", institutes, "ABC"),
    { code: "ABC", question: "What is the fee?", switched: false },
  );
});

test("requires a code for an unknown sender or unknown institute code", () => {
  assert.equal(resolveInstituteSelection("What is the fee?", institutes, null), null);
  assert.equal(parseInstitutePrefix("XYZ What is the fee?", institutes), null);
});
