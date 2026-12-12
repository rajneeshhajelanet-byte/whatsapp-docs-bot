import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import workspaceHandler from "../netlify/functions/workspace.mjs";
import adminHandler from "../netlify/functions/admin.mjs";
import {
  deleteAuditUser,
  saveAuditUser,
} from "../netlify/functions/lib/accreditation-store.mjs";
import {
  deleteWorkspaceChat,
  deleteWorkspaceSession,
  saveWorkspaceChat,
} from "../netlify/functions/lib/workspace-store.mjs";

const password = "test-workspace-password-123";
const owner = "ws.test.owner";
const other = "ws.test.other";
const chatId = "123e4567-e89b-42d3-a456-426614174111";

function makeUser(username) {
  const salt = crypto.randomBytes(16).toString("hex");
  return {
    username,
    role: "workspace_user",
    collegeCode: "DBIT",
    enabled: true,
    passwordSalt: salt,
    passwordHash: crypto.scryptSync(password, salt, 64).toString("hex"),
    failedAttempts: 0,
    lockedUntil: 0,
  };
}

async function login(username) {
  const response = await workspaceHandler(new Request(
    "https://example.test/.netlify/functions/workspace?action=login",
    {
      method: "POST",
      headers: { Origin: "https://example.test", "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    },
  ));
  assert.equal(response.status, 200);
  return decodeURIComponent(response.headers.get("set-cookie").match(/workspace_session=([^;]+)/u)[1]);
}

test("workspace accounts use separate sessions and private chat ownership", async () => {
  const users = [makeUser(owner), makeUser(other)];
  await Promise.all(users.map(saveAuditUser));
  const savedChat = {
    id: chatId,
    username: owner,
    collegeCode: "DBIT",
    title: "Private mapping",
    instruction: "Match by roll number",
    outputs: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await saveWorkspaceChat(savedChat);
  const ownerSession = await login(owner);
  const otherSession = await login(other);
  try {
    const ownerResponse = await workspaceHandler(new Request(
      `https://example.test/.netlify/functions/workspace?action=chat&id=${chatId}`,
      { headers: { Cookie: `workspace_session=${encodeURIComponent(ownerSession)}` } },
    ));
    assert.equal(ownerResponse.status, 200);
    const otherResponse = await workspaceHandler(new Request(
      `https://example.test/.netlify/functions/workspace?action=chat&id=${chatId}`,
      { headers: { Cookie: `workspace_session=${encodeURIComponent(otherSession)}` } },
    ));
    assert.equal(otherResponse.status, 404);
    const chatsResponse = await workspaceHandler(new Request(
      "https://example.test/.netlify/functions/workspace?action=chats",
      { headers: { Cookie: `workspace_session=${encodeURIComponent(otherSession)}` } },
    ));
    assert.deepEqual((await chatsResponse.json()).chats, []);
  } finally {
    await Promise.all([
      deleteWorkspaceSession(ownerSession),
      deleteWorkspaceSession(otherSession),
      deleteWorkspaceChat("DBIT", owner, chatId),
      deleteAuditUser(owner),
      deleteAuditUser(other),
    ]);
  }
});

test("workspace-only account cannot sign in through the admin endpoint", async () => {
  const previous = process.env.SUPER_ADMIN_PASSWORD;
  process.env.SUPER_ADMIN_PASSWORD = "test-super-admin-password";
  await saveAuditUser(makeUser(owner));
  try {
    const response = await adminHandler(new Request(
      "https://example.test/.netlify/functions/admin?action=login",
      {
        method: "POST",
        headers: { Origin: "https://example.test", "Content-Type": "application/json" },
        body: JSON.stringify({ username: owner, password }),
      },
    ));
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /workspace sign-in/u);
  } finally {
    await deleteAuditUser(owner);
    if (previous === undefined) delete process.env.SUPER_ADMIN_PASSWORD;
    else process.env.SUPER_ADMIN_PASSWORD = previous;
  }
});
