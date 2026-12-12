import test from "node:test";
import assert from "node:assert/strict";
import { readGoogleDriveSource } from "../netlify/functions/lib/google-drive.mjs";

test("Google Drive reader refreshes OAuth and reads supported files with source links", async () => {
  const previous = {
    clientId: process.env.GOOGLE_DRIVE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
    refreshToken: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
  };
  process.env.GOOGLE_DRIVE_CLIENT_ID = "test-client";
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = "test-secret";
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "test-refresh-token";
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    requests.push({ url, init });
    if (url.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "test-access-token" });
    }
    if (url.pathname === "/drive/v3/files") {
      return Response.json({
        files: [
          {
            id: "text-file",
            name: "fees.txt",
            mimeType: "text/plain",
            size: "20",
            modifiedTime: "2026-12-01T00:00:00Z",
            webViewLink: "https://drive.google.com/file/d/text-file/view",
          },
          {
            id: "unsupported-file",
            name: "archive.zip",
            mimeType: "application/zip",
            modifiedTime: "2026-12-02T00:00:00Z",
          },
        ],
      });
    }
    if (url.pathname === "/drive/v3/files/text-file") {
      return new Response("Approved fee information.", {
        headers: { "content-length": "25" },
      });
    }
    throw new Error(`Unexpected request: ${url.href}`);
  };
  try {
    const result = await readGoogleDriveSource({
      folderId: "1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO",
      permissionConfirmed: true,
    }, "What are the fees?", { fetchImpl });
    assert.deepEqual(result.documents, [{
      name: "fees.txt",
      sourceUrl: "https://drive.google.com/file/d/text-file/view",
      content: "Approved fee information.",
    }]);
    assert.deepEqual(result.media, []);
    assert.equal(requests[0].init.method, "POST");
    assert.match(requests[0].init.body.toString(), /grant_type=refresh_token/u);
    assert.equal(requests[1].url.searchParams.get("q"),
      "'1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO' in parents and trashed = false");
    assert.equal(requests[2].init.headers.Authorization, "Bearer test-access-token");
  } finally {
    for (const [key, value] of Object.entries({
      GOOGLE_DRIVE_CLIENT_ID: previous.clientId,
      GOOGLE_DRIVE_CLIENT_SECRET: previous.clientSecret,
      GOOGLE_DRIVE_REFRESH_TOKEN: previous.refreshToken,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Google Drive reader fails explicitly when OAuth credentials are missing", async () => {
  const previous = {
    clientId: process.env.GOOGLE_DRIVE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
    refreshToken: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
  };
  delete process.env.GOOGLE_DRIVE_CLIENT_ID;
  delete process.env.GOOGLE_DRIVE_CLIENT_SECRET;
  delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
  try {
    await assert.rejects(
      readGoogleDriveSource({
        folderId: "1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO",
        permissionConfirmed: true,
      }, "fees"),
      /OAuth client ID, client secret, and refresh token are missing/u,
    );
  } finally {
    for (const [key, value] of Object.entries({
      GOOGLE_DRIVE_CLIENT_ID: previous.clientId,
      GOOGLE_DRIVE_CLIENT_SECRET: previous.clientSecret,
      GOOGLE_DRIVE_REFRESH_TOKEN: previous.refreshToken,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Google Drive reader validates folder authorization and ID", async () => {
  await assert.rejects(
    readGoogleDriveSource({ folderId: "../private", permissionConfirmed: true }, "fees"),
    /folder ID is invalid/u,
  );
  await assert.rejects(
    readGoogleDriveSource({ folderId: "valid-folder-id-12345" }, "fees"),
    /no recorded organization permission confirmation/u,
  );
});
