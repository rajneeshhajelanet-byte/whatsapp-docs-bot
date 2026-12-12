import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import ExcelJS from "exceljs";
import workspaceHandler from "../netlify/functions/workspace.mjs";
import { deleteAuditUser, saveAuditUser } from "../netlify/functions/lib/accreditation-store.mjs";
import {
  deleteWorkspaceChat,
  deleteWorkspaceDriveToken,
  deleteWorkspaceSession,
  saveWorkspaceDriveToken,
  saveWorkspaceSettings,
} from "../netlify/functions/lib/workspace-store.mjs";

const username = "ws.flow.e2e";
const password = "workspace-flow-password-123";
const rootId = "1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO";
const inputId = "inputFolder0001";
const outputId = "outputFolder0001";
const sourceId = "sourceFile00001";
const targetId = "targetFile00001";
const generatedId = "generatedFile0001";
const xlsxMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const folderMime = "application/vnd.google-apps.folder";

async function workbookBytes(sheetName, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function encryptedToken(refreshToken, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(refreshToken, "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
}

function driveMock(sourceBytes, targetBytes) {
  const files = new Map([
    [rootId, { id: rootId, name: "DBIT", mimeType: folderMime, parents: [] }],
    [inputId, { id: inputId, name: "Input", mimeType: folderMime, parents: [rootId] }],
    [outputId, { id: outputId, name: "Output", mimeType: folderMime, parents: [rootId] }],
    [sourceId, { id: sourceId, name: "marks.xlsx", mimeType: xlsxMime, parents: [inputId], size: "20" }],
    [targetId, { id: targetId, name: "results.xlsx", mimeType: xlsxMime, parents: [inputId], size: "20" }],
  ]);
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "flow-access-token" });
    if (url.hostname === "generativelanguage.googleapis.com") {
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          sourceKey: "Roll Number",
          targetKey: "Student ID",
          mappings: [{ sourceColumn: "Marks", targetColumn: "Final Marks" }],
        }) }] } }],
      });
    }
    assert.equal(init.headers?.Authorization, "Bearer flow-access-token");
    if (url.pathname === "/drive/v3/files") {
      const parent = url.searchParams.get("q")?.match(/'([^']+)' in parents/u)?.[1];
      return Response.json({ files: [...files.values()].filter((item) => item.parents?.includes(parent)) });
    }
    if (url.pathname === "/upload/drive/v3/files") {
      const generated = {
        id: generatedId,
        name: "marks-mapped.xlsx",
        mimeType: xlsxMime,
        parents: [outputId],
        appProperties: { workspaceGeneratedBy: "whatsapp-docs-bot", workspaceChatId: chatId },
        webViewLink: "https://drive.google.com/file/d/generatedFile0001/view",
      };
      files.set(generatedId, generated);
      return Response.json(generated);
    }
    const id = decodeURIComponent(url.pathname.split("/").pop());
    const file = files.get(id);
    if (!file) return Response.json({ error: "not found" }, { status: 404 });
    if (init.method === "PATCH") {
      Object.assign(file, JSON.parse(init.body));
      return Response.json(file);
    }
    if (url.searchParams.get("alt") === "media") {
      return new Response(id === sourceId ? sourceBytes : targetBytes);
    }
    return Response.json(file);
  };
  return { fetchImpl, files, setSourceBytes: (bytes) => { sourceBytes = bytes; } };
}

let chatId = "";

test("full workspace flow previews exact files, generates output, and trashes only that output", async () => {
  chatId = "";
  const sourceBytes = await workbookBytes("Marks", ["Roll Number", "Marks"], [["R-1", 88]]);
  const targetBytes = await workbookBytes("Results", ["Student ID", "Final Marks"], [["R-1", ""]]);
  const changedSourceBytes = await workbookBytes("Marks", ["Roll Number", "Marks"], [["R-1", 95]]);
  const previous = {
    encryptionKey: process.env.WORKSPACE_TOKEN_ENCRYPTION_KEY,
    clientId: process.env.GOOGLE_DRIVE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
    geminiKey: process.env.GEMINI_API_KEY,
    fetch: globalThis.fetch,
  };
  const key = crypto.randomBytes(32);
  process.env.WORKSPACE_TOKEN_ENCRYPTION_KEY = key.toString("base64");
  process.env.GOOGLE_DRIVE_CLIENT_ID = "workspace-test-client";
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = "workspace-test-secret";
  process.env.GEMINI_API_KEY = "workspace-test-gemini-key";
  const mock = driveMock(sourceBytes, targetBytes);
  globalThis.fetch = mock.fetchImpl;
  const salt = crypto.randomBytes(16).toString("hex");
  const sessionUser = {
    username,
    role: "workspace_user",
    collegeCode: "DBIT",
    enabled: true,
    passwordSalt: salt,
    passwordHash: crypto.scryptSync(password, salt, 64).toString("hex"),
    failedAttempts: 0,
    lockedUntil: 0,
  };
  await saveAuditUser(sessionUser);
  await saveWorkspaceDriveToken("DBIT", username, {
    encryptedRefreshToken: encryptedToken("workspace-refresh-token", key),
  });
  await saveWorkspaceSettings("DBIT", username, { inputFolderId: inputId, outputFolderId: outputId });

  const send = async (action, { method = "GET", body, cookie } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = `workspace_session=${encodeURIComponent(cookie)}`;
    if (method === "POST") {
      headers.Origin = "https://workspace.test";
      headers["Content-Type"] = "application/json";
    }
    return workspaceHandler(new Request(
      `https://workspace.test/.netlify/functions/workspace?action=${action}`,
      { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) },
    ));
  };
  let sessionToken = "";
  try {
    const login = await send("login", { method: "POST", body: { username, password } });
    assert.equal(login.status, 200);
    sessionToken = decodeURIComponent(login.headers.get("set-cookie").match(/workspace_session=([^;]+)/u)[1]);
    const created = await send("chat-create", {
      method: "POST",
      cookie: sessionToken,
      body: {
        title: "Term marks",
        instruction: "Match Roll Number and copy Marks to Final Marks.",
        sourceFileId: sourceId,
        targetFileId: targetId,
        sourceSheetName: "Marks",
        targetSheetName: "Results",
      },
    });
    assert.equal(created.status, 201);
    chatId = (await created.json()).chat.id;
    const proposal = await send("propose", {
      method: "POST",
      cookie: sessionToken,
      body: { id: chatId },
    });
    const proposalBody = await proposal.json();
    assert.equal(proposal.status, 200, JSON.stringify(proposalBody));
    assert.equal(proposalBody.preview.matchedRows, 1);
    assert.equal(proposalBody.chat.preview.preview, undefined);

    mock.setSourceBytes(changedSourceBytes);
    const staleRun = await send("run", {
      method: "POST",
      cookie: sessionToken,
      body: { id: chatId, previewVersion: proposalBody.previewVersion },
    });
    assert.equal(staleRun.status, 409);

    mock.setSourceBytes(sourceBytes);
    const generated = await send("run", {
      method: "POST",
      cookie: sessionToken,
      body: { id: chatId, previewVersion: proposalBody.previewVersion },
    });
    assert.equal(generated.status, 200);
    assert.equal((await generated.json()).matchedRows, 1);
    assert.equal(mock.files.get(generatedId).trashed, undefined);

    const deleted = await send("chat-delete", { method: "POST", cookie: sessionToken, body: { id: chatId } });
    assert.equal(deleted.status, 200);
    assert.equal(mock.files.get(generatedId).trashed, true);
    const missing = await send(`chat&id=${chatId}`, { cookie: sessionToken });
    assert.equal(missing.status, 404);
  } finally {
    if (sessionToken) await deleteWorkspaceSession(sessionToken);
    if (chatId) await deleteWorkspaceChat("DBIT", username, chatId);
    await deleteWorkspaceDriveToken("DBIT", username);
    await saveWorkspaceSettings("DBIT", username, null);
    await deleteAuditUser(username);
    if (previous.encryptionKey === undefined) delete process.env.WORKSPACE_TOKEN_ENCRYPTION_KEY;
    else process.env.WORKSPACE_TOKEN_ENCRYPTION_KEY = previous.encryptionKey;
    if (previous.clientId === undefined) delete process.env.GOOGLE_DRIVE_CLIENT_ID;
    else process.env.GOOGLE_DRIVE_CLIENT_ID = previous.clientId;
    if (previous.clientSecret === undefined) delete process.env.GOOGLE_DRIVE_CLIENT_SECRET;
    else process.env.GOOGLE_DRIVE_CLIENT_SECRET = previous.clientSecret;
    if (previous.geminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous.geminiKey;
    globalThis.fetch = previous.fetch;
  }
});
