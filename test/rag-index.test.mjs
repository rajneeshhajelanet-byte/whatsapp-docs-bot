import test from "node:test";
import assert from "node:assert/strict";
import {
  searchDriveRagIndex,
  syncDriveFolderToRag,
} from "../netlify/functions/lib/rag-index.mjs";
import { triggerDriveIndexSync } from "../netlify/functions/lib/rag-index-jobs.mjs";
import ragIndexBackground from "../netlify/functions/rag-index-background.mjs";
import ragWorker from "../cloudflare/worker.mjs";

const source = {
  folderId: "1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO",
  permissionConfirmed: true,
};

function setEnvironment(values) {
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, values);
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test("Drive index sync writes extracted chunks and search returns indexed sources", async () => {
  const restore = setEnvironment({
    GOOGLE_DRIVE_CLIENT_ID: "test-client",
    GOOGLE_DRIVE_CLIENT_SECRET: "test-secret",
    GOOGLE_DRIVE_REFRESH_TOKEN: "test-refresh-token",
    RAG_INDEX_URL: "https://index.example.workers.dev",
    RAG_INDEX_TOKEN: "test-index-token",
  });
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    requests.push({ url, init });
    if (url.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "test-access-token" });
    }
    if (url.pathname === "/drive/v3/files") {
      return Response.json({
        files: [{
          id: "approved-text",
          name: "fees.txt",
          mimeType: "text/plain",
          size: "25",
          modifiedTime: "2026-12-01T00:00:00Z",
          webViewLink: "https://drive.google.com/file/d/approved-text/view",
        }],
      });
    }
    if (url.pathname === "/drive/v3/files/approved-text") {
      return new Response("Approved fee information.", {
        headers: { "content-length": "25" },
      });
    }
    if (url.pathname === "/sync") {
      return Response.json({ chunksIndexed: JSON.parse(init.body).chunks.length });
    }
    if (url.pathname === "/search") {
      return Response.json({
        results: [{
          name: "fees.txt",
          sourceUrl: "https://drive.google.com/file/d/approved-text/view",
          content: "Approved fee information.",
        }],
      });
    }
    throw new Error(`Unexpected request: ${url.href}`);
  };

  try {
    const result = await syncDriveFolderToRag("dbit", source, { fetchImpl });
    assert.equal(result.filesRead, 1);
    assert.equal(result.chunksIndexed, 1);
    const syncRequest = requests.find(({ url }) => url.pathname === "/sync");
    const payload = JSON.parse(syncRequest.init.body);
    assert.equal(payload.collegeCode, "DBIT");
    assert.equal(payload.folderId, source.folderId);
    assert.equal(payload.chunks[0].name, "fees.txt");
    assert.equal(payload.chunks[0].text, "Approved fee information.");
    assert.equal(syncRequest.init.headers.Authorization, "Bearer test-index-token");

    const results = await searchDriveRagIndex("DBIT", source, "fees", { fetchImpl });
    assert.equal(results[0].sourceUrl, "https://drive.google.com/file/d/approved-text/view");
    const searchRequest = requests.find(({ url }) => url.pathname === "/search");
    assert.deepEqual(JSON.parse(searchRequest.init.body), {
      collegeCode: "DBIT",
      folderId: source.folderId,
      question: "fees",
    });
  } finally {
    restore();
  }
});

test("Drive index sync keeps the prior index when a Drive file cannot be read", async () => {
  const restore = setEnvironment({
    GOOGLE_DRIVE_CLIENT_ID: "test-client",
    GOOGLE_DRIVE_CLIENT_SECRET: "test-secret",
    GOOGLE_DRIVE_REFRESH_TOKEN: "test-refresh-token",
    RAG_INDEX_URL: "https://index.example.workers.dev",
    RAG_INDEX_TOKEN: "test-index-token",
  });
  const indexRequests = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "test-access-token" });
    }
    if (url.pathname === "/drive/v3/files") {
      return Response.json({
        files: [{
          id: "broken-file",
          name: "broken.txt",
          mimeType: "text/plain",
          size: "20",
        }],
      });
    }
    if (url.pathname === "/drive/v3/files/broken-file") {
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
    indexRequests.push(url.pathname);
    return Response.json({ chunksIndexed: 0 });
  };

  try {
    await assert.rejects(
      syncDriveFolderToRag("DBIT", source, { fetchImpl }),
      /Could not read 1 Drive file\(s\); the existing index was not changed/u,
    );
    assert.deepEqual(indexRequests, []);
  } finally {
    restore();
  }
});

test("Cloudflare Worker protects the index API and scopes D1 queries to the source", async () => {
  const statements = [];
  const batches = [];
  const env = {
    RAG_INDEX_TOKEN: "test-index-token",
    DB: {
      prepare(sql) {
        return {
          sql,
          bind(...bindings) {
            const statement = { sql, bindings };
            statements.push(statement);
            return {
              ...statement,
              all: async () => ({ results: [{ name: "fees.txt" }] }),
              run: async () => ({ meta: { changes: 1 } }),
            };
          },
        };
      },
      async batch(batch) {
        batches.push(batch);
        return [];
      },
    },
  };
  const unauthorized = await ragWorker.fetch(new Request("https://index.example.workers.dev/search", {
    method: "POST",
    body: JSON.stringify({ collegeCode: "DBIT", folderId: source.folderId, question: "fees" }),
  }), env);
  assert.equal(unauthorized.status, 401);

  const syncResponse = await ragWorker.fetch(new Request("https://index.example.workers.dev/sync", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-index-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      collegeCode: "DBIT",
      folderId: source.folderId,
      chunks: [{
        fileId: "file-1",
        sourceUrl: "https://drive.google.com/file/d/file-1/view",
        name: "fees.txt",
        modifiedTime: "",
        text: "Approved fee details.",
      }],
    }),
  }), env);
  assert.equal(syncResponse.status, 200);
  assert.equal((await syncResponse.json()).chunksIndexed, 1);
  assert.equal(batches.length, 1);
  assert.match(batches[0][0].sql, /DELETE FROM rag_chunks/u);
  assert.match(batches[0][1].sql, /INSERT INTO rag_chunks/u);
  assert.equal(batches[0][1].bindings.length, 7);

  const searchResponse = await ragWorker.fetch(new Request("https://index.example.workers.dev/search", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-index-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ collegeCode: "DBIT", folderId: source.folderId, question: "fees?" }),
  }), env);
  assert.equal(searchResponse.status, 200);
  assert.deepEqual((await searchResponse.json()).results, [{ name: "fees.txt" }]);
  assert.deepEqual(statements.at(-1).bindings.slice(0, 2), ["DBIT", source.folderId]);
});

test("D1 index endpoint configuration must use HTTPS", async () => {
  const restore = setEnvironment({
    RAG_INDEX_URL: "http://index.example.workers.dev",
    RAG_INDEX_TOKEN: "test-index-token",
  });
  try {
    await assert.rejects(
      searchDriveRagIndex("DBIT", source, "fees", { fetchImpl: async () => assert.fail("Should not fetch") }),
      /must use HTTPS/u,
    );
  } finally {
    restore();
  }
});

test("manual sync queues a private background job without exposing its token", async () => {
  const restore = setEnvironment({
    RAG_INDEX_URL: "https://index.example.workers.dev",
    RAG_INDEX_TOKEN: "test-index-token",
  });
  const oldFetch = globalThis.fetch;
  let queuedRequest;
  globalThis.fetch = async (input, init) => {
    queuedRequest = { url: new URL(input), init };
    return new Response(null, { status: 202 });
  };
  try {
    await triggerDriveIndexSync("https://bot.example.netlify.app", "DBIT", source.folderId);
    assert.equal(queuedRequest.url.pathname, "/.netlify/functions/rag-index-background");
    assert.equal(queuedRequest.init.headers.Authorization, "Bearer test-index-token");
    assert.deepEqual(JSON.parse(queuedRequest.init.body), {
      collegeCode: "DBIT",
      folderId: source.folderId,
    });
  } finally {
    globalThis.fetch = oldFetch;
    restore();
  }
});

test("background sync rejects requests without the server-side bearer token", async () => {
  const restore = setEnvironment({ RAG_INDEX_TOKEN: "test-index-token" });
  try {
    const response = await ragIndexBackground(new Request("https://bot.example.netlify.app/sync", {
      method: "POST",
      body: JSON.stringify({ collegeCode: "DBIT", folderId: source.folderId }),
    }));
    assert.equal(response.status, 401);
  } finally {
    restore();
  }
});
