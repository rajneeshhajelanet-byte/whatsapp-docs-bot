import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getDataStore, getLocalDataDirectory } from "./data.mjs";

const STORE = "whatsapp-docs-workspace";

function keyPart(value) {
  return encodeURIComponent(String(value));
}

function sessionKey(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function recordKey(...parts) {
  return parts.map(keyPart).join("/");
}

async function getJson(key) {
  const store = await getDataStore(STORE);
  if (store) return store.get(key, { type: "json" });
  try {
    return JSON.parse(await fs.readFile(getLocalDataDirectory("workspace", `${key}.json`), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function setJson(key, value) {
  const store = await getDataStore(STORE);
  if (store) return store.setJSON(key, value);
  const file = getLocalDataDirectory("workspace", `${key}.json`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  return fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function deleteKey(key) {
  const store = await getDataStore(STORE);
  if (store) return store.delete(key);
  try {
    await fs.unlink(getLocalDataDirectory("workspace", `${key}.json`));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function createWorkspaceSession(token, expiresAt, identity) {
  return setJson(`sessions/${sessionKey(token)}`, { expiresAt, ...identity });
}

export async function getWorkspaceSession(token) {
  const key = `sessions/${sessionKey(token)}`;
  const session = await getJson(key);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    await deleteKey(key);
    return null;
  }
  return session;
}

export async function deleteWorkspaceSession(token) {
  return deleteKey(`sessions/${sessionKey(token)}`);
}

export async function saveWorkspaceOAuthState(state, value) {
  const key = crypto.createHash("sha256").update(state).digest("hex");
  return setJson(`oauth-state/${key}`, value);
}

export async function consumeWorkspaceOAuthState(state) {
  const key = crypto.createHash("sha256").update(state).digest("hex");
  const value = await getJson(`oauth-state/${key}`);
  if (value) await deleteKey(`oauth-state/${key}`);
  return value;
}

export async function getWorkspaceDriveToken(collegeCode, username) {
  return getJson(`drive-tokens/${recordKey(collegeCode, username)}`);
}

export async function saveWorkspaceDriveToken(collegeCode, username, token) {
  return setJson(`drive-tokens/${recordKey(collegeCode, username)}`, token);
}

export async function deleteWorkspaceDriveToken(collegeCode, username) {
  return deleteKey(`drive-tokens/${recordKey(collegeCode, username)}`);
}

export async function getWorkspaceSettings(collegeCode, username) {
  return getJson(`settings/${recordKey(collegeCode, username)}`);
}

export async function saveWorkspaceSettings(collegeCode, username, settings) {
  return setJson(`settings/${recordKey(collegeCode, username)}`, settings);
}

export async function getWorkspaceChat(collegeCode, username, chatId) {
  return getJson(`chats/${recordKey(collegeCode, username, chatId)}`);
}

export async function saveWorkspaceChat(chat) {
  return setJson(`chats/${recordKey(chat.collegeCode, chat.username, chat.id)}`, chat);
}

export async function deleteWorkspaceChat(collegeCode, username, chatId) {
  return deleteKey(`chats/${recordKey(collegeCode, username, chatId)}`);
}

export async function listWorkspaceChats(collegeCode, username) {
  const prefix = `chats/${recordKey(collegeCode, username)}/`;
  const store = await getDataStore(STORE);
  if (store) {
    const { blobs = [] } = await store.list({ prefix });
    const chats = await Promise.all(blobs.map((blob) => store.get(blob.key, { type: "json" })));
    return chats.filter(Boolean).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
  const directory = getLocalDataDirectory("workspace", prefix);
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const chats = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    chats.push(JSON.parse(await fs.readFile(path.join(directory, entry.name), "utf8")));
  }
  return chats.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
