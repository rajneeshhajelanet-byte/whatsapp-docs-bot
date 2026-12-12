import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  admissionOfferPrompt,
  beginAdmissionLead,
  createQuestionEvent,
  getAdmissionInsights,
  handleAdmissionLeadMessage,
  isUnansweredReply,
} from "../netlify/functions/lib/admission-analytics.mjs";
import {
  deleteAdmissionLead,
  deleteLeadConversation,
  deleteQuestionEvent,
  getAdmissionLead,
  listQuestionEvents,
  saveQuestionEvent,
} from "../netlify/functions/lib/admission-store.mjs";
import { createAdminSession, deleteAdminSession } from "../netlify/functions/lib/data.mjs";
import adminApi from "../netlify/functions/admin.mjs";
import {
  deleteImportedDocument,
  getImportedDocument,
  getPublishedWebsiteDocuments,
} from "../netlify/functions/lib/website-import-store.mjs";

const collegeCode = `L${Date.now().toString(36).toUpperCase()}`;
const phone = `91999${Date.now().toString().slice(-7)}`;

test("admission lead flow asks consent before details and saves the lead after completion", async () => {
  let state = await beginAdmissionLead({
    collegeCode,
    phone,
    source: "QR",
    firstQuestion: "What is the admission eligibility?",
  });
  assert.equal(state.kind, "offer");

  const branches = ["Computer Engineering", "Information Technology"];
  let prompt = await handleAdmissionLeadMessage({
    collegeCode, phone, text: "Yes, contact me", replyId: "admission:yes", branches,
  });
  assert.match(prompt.text, /used only by the college admission team/u);
  assert.match(prompt.text, /STOP/u);
  assert.equal(prompt.interactive.options[0].id, "lead:consent:yes");

  prompt = await handleAdmissionLeadMessage({
    collegeCode, phone, text: "I consent", replyId: "lead:consent:yes", branches,
  });
  assert.match(prompt.text, /What is your name/u);
  prompt = await handleAdmissionLeadMessage({ collegeCode, phone, text: "Demo Applicant", branches });
  assert.equal(prompt.interactive.type, "list");
  prompt = await handleAdmissionLeadMessage({
    collegeCode, phone, text: "Computer Engineering", replyId: "lead:branch:0", branches,
  });
  assert.match(prompt.text, /current status/u);
  prompt = await handleAdmissionLeadMessage({
    collegeCode, phone, text: "12th passed", replyId: "lead:status:1", branches,
  });
  assert.match(prompt.text, /entrance exam/u);
  prompt = await handleAdmissionLeadMessage({
    collegeCode, phone, text: "MHT-CET", replyId: "lead:exam:0", branches,
  });
  assert.match(prompt.text, /score/u);
  prompt = await handleAdmissionLeadMessage({ collegeCode, phone, text: "skip", branches });
  assert.match(prompt.text, /city/u);
  prompt = await handleAdmissionLeadMessage({ collegeCode, phone, text: "skip", branches });
  assert.match(prompt.text, /Reference/u);

  const lead = await getAdmissionLead(collegeCode, phone);
  assert.equal(lead.college_code, collegeCode);
  assert.equal(lead.phone, phone);
  assert.equal(lead.name, "Demo Applicant");
  assert.equal(lead.branch, "Computer Engineering");
  assert.equal(lead.currentStatus, "12th passed");
  assert.equal(lead.entranceExam, "MHT-CET");
  assert.equal(lead.source, "QR");
  assert.equal(lead.status, "New");

  const duplicate = await beginAdmissionLead({
    collegeCode,
    phone,
    source: "direct",
    firstQuestion: "Are admissions open?",
  });
  assert.equal(duplicate.kind, "existing");
  assert.equal((await getAdmissionLead(collegeCode, phone)).id, lead.id);
  assert.equal((await getAdmissionLead(collegeCode, phone)).lastQuestion, "Are admissions open?");
  const stop = await handleAdmissionLeadMessage({ collegeCode, phone, text: "STOP" });
  assert.match(stop.text, /opted out/u);
  assert.equal((await getAdmissionLead(collegeCode, phone)).status, "Not interested");
  await deleteAdmissionLead(collegeCode, phone);

  const hindiPhone = `${phone}1`;
  const hindiOffer = admissionOfferPrompt("hi");
  assert.match(hindiOffer.text, /प्रवेश टीम/u);
  await beginAdmissionLead({
    collegeCode,
    phone: hindiPhone,
    source: "direct",
    firstQuestion: "प्रवेश कैसे लें?",
    language: "hi",
  });
  const hindiConsent = await handleAdmissionLeadMessage({
    collegeCode, phone: hindiPhone, text: "हाँ", replyId: "admission:yes", branches,
  });
  assert.match(hindiConsent.text, /सहमति देते हैं/u);
  await deleteLeadConversation(collegeCode, hindiPhone);
});

test("unanswered analytics stores sanitized questions and aggregates topics without raw phone", async () => {
  const event = createQuestionEvent({
    collegeCode,
    phone: "919876543210",
    question: "My name is Applicant Demo, call me at 919876543210 about admission fees",
    language: "en",
    answered: false,
    timestamp: new Date().toISOString(),
  });
  assert.equal(event.topic, "admission");
  assert.equal(event.phoneMasked, "***3210");
  assert.doesNotMatch(event.question, /919876543210|Applicant Demo/u);
  assert.equal(isUnansweredReply("This detail is not available; please contact the college office."), true);

  const id = await saveQuestionEvent(event);
  try {
    const insights = await getAdmissionInsights(collegeCode);
    assert.equal(insights.totals.month, 1);
    assert.equal(insights.topics.month.admission, 1);
    assert.equal(insights.unanswered[0].count, 1);
    assert.equal(insights.leadFunnel.enquiries, 1);
    const stored = (await listQuestionEvents(collegeCode)).find((item) => item.id === id);
    assert.equal(stored.phone, undefined);
  } finally {
    await deleteQuestionEvent(collegeCode, id);
  }
});

test("college admins cannot cross scopes and FAQ answers enter pending review", async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  await createAdminSession(token, Date.now() + 60_000, {
    username: "admission-college-admin",
    role: "college_admin",
    collegeCode: "DBIT",
  });
  let documentId = "";
  try {
    const forbidden = await adminApi(new Request(
      "http://localhost/admin-api?action=admission-leads&collegeCode=ABC",
      { headers: { cookie: `admin_session=${encodeURIComponent(token)}` } },
    ));
    assert.equal(forbidden.status, 400);

    const response = await adminApi(new Request("http://localhost/admin-api?action=insight-answer", {
      method: "POST",
      headers: {
        cookie: `admin_session=${encodeURIComponent(token)}`,
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        collegeCode: "DBIT",
        question: "How do I apply for admission?",
        answer: "Check the college admission page for the current application procedure.",
      }),
    }));
    assert.equal(response.status, 201);
    const { document } = await response.json();
    documentId = document.id;
    const stored = await getImportedDocument("DBIT", documentId);
    assert.equal(stored.status, "pending_review");
    const published = await getPublishedWebsiteDocuments("DBIT", "docs/DBIT");
    assert.equal(published.some((item) => item.name === stored.filename), false);
  } finally {
    if (documentId) await deleteImportedDocument("DBIT", documentId);
    await deleteAdminSession(token);
  }
});

test("viewer accounts cannot access admission leads", async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  await createAdminSession(token, Date.now() + 60_000, {
    username: "admission-viewer-test",
    role: "viewer",
    collegeCode,
  });
  try {
    const response = await adminApi(new Request(
      `http://localhost/admin-api?action=admission-leads&collegeCode=${collegeCode}`,
      { headers: { cookie: `admin_session=${encodeURIComponent(token)}` } },
    ));
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /admission lead access/iu);
  } finally {
    await deleteAdminSession(token);
  }
});
