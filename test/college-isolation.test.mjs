// Isolation test (end to end): map the test number to College B, ask a question whose answer
// exists only on College A's website. The bot must reply "This information is not on the website."
// and no College A source URL may appear anywhere in what is sent back.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { seedChunk, startHarness, text, voice } from "./support/site-rag-harness.mjs";
import { setAdminSenderMapping } from "../netlify/functions/lib/data.mjs";
import { createQuestionEvent } from "../netlify/functions/lib/admission-analytics.mjs";
import { deleteLeadConversation, deleteQuestionEvent, listQuestionEvents } from "../netlify/functions/lib/admission-store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COLLEGE_A = "DBIT";
const COLLEGE_B = "ABC";
const A_URL = "https://college-a.example/hostel.html";
const B_URL = "https://college-b.example/library.html";
const QUESTION = "What is the girls hostel fee?";

async function cleanup(sender) {
  const hash = crypto.createHash("sha256").update(sender).digest("hex");
  await fs.rm(path.join(ROOT, ".local-data", "senders", `${hash}.json`), { force: true });
  const { userKey } = createQuestionEvent({ collegeCode: COLLEGE_A, phone: sender, question: "", language: "en", answered: true });
  for (const code of [COLLEGE_A, COLLEGE_B]) {
    await deleteLeadConversation(code, sender);
    for (const event of await listQuestionEvents(code)) if (event.userKey === userKey) await deleteQuestionEvent(code, event.id);
  }
}

test("a number mapped to College B never gets College A's website answer", async () => {
  const sender = `9199${crypto.randomInt(10_000_000, 99_999_999)}`;
  const harness = await startHarness({
    liveWebsites: { [COLLEGE_A]: ["https://college-a.example/"], [COLLEGE_B]: ["https://college-b.example/"] },
    transcript: { text: QUESTION, language: "en", duration: 4 },
  });
  try {
    await seedChunk(harness.env, COLLEGE_A, A_URL, "Hostel", "The girls hostel fee is Rs 90,000 per year including mess.");
    await seedChunk(harness.env, COLLEGE_B, B_URL, "Library", "Library timings are 9 am to 6 pm on weekdays. Books can be issued for 14 days.");
    const leaked = () => harness.replies.some((reply) => reply.includes("college-a.example"));

    // Positive control: mapped to College A, the same question finds College A's page.
    await setAdminSenderMapping(sender, COLLEGE_A);
    await harness.send(sender, text(QUESTION));
    assert.ok(leaked(), "control failed: College A's own answer should cite its URL");
    harness.replies.length = 0;

    // First message sent back for one inbound message (an admission offer may follow it).
    const answerTo = async (message) => {
      const before = harness.replies.length;
      await harness.send(sender, message);
      return harness.replies[before];
    };

    // The test: admin maps the number to College B.
    await setAdminSenderMapping(sender, COLLEGE_B);
    assert.match(await answerTo(text(QUESTION)), /This information is not on the website\./);
    assert.ok(!leaked(), `College A URL leaked: ${harness.replies.join(" | ")}`);

    // Typing College A's code does not switch the mapped number.
    assert.match(await answerTo(text(`${COLLEGE_A} ${QUESTION}`)), /linked to ABC Coaching Institute/);
    assert.ok(!leaked());

    // Same question as a voice note.
    assert.match(await answerTo(voice()),
      new RegExp(`^You asked: ${QUESTION.replace("?", "\\?")}\\n\\nThis information is not on the website\\.`));
    assert.ok(!leaked());

    // After the control, every website search ran for College B only.
    const searches = harness.workerCalls.filter((c) => c.path === "/search");
    assert.ok(searches.length >= 3);
    assert.deepEqual([...new Set(searches.slice(1).map((c) => c.collegeId))], [COLLEGE_B]);
    assert.ok(!harness.geminiPrompts.slice(1).some((p) => p.includes("college-a.example")), "College A text reached the model");
  } finally {
    await harness.stop();
    await cleanup(sender);
  }
});
