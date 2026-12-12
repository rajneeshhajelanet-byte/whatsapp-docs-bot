import test from "node:test";
import assert from "node:assert/strict";
import {
  downloadWorkspaceSpreadsheet,
  listWorkspaceFolders,
  listWorkspaceSpreadsheets,
  trashWorkspaceOutput,
  uploadWorkspaceSpreadsheet,
} from "../netlify/functions/lib/workspace-drive.mjs";

const rootId = "rootFolder001";
const inputId = "inputFolder001";
const outputId = "outputFolder001";
const outsideId = "outsideFolder01";
const sourceId = "sourceFile0001";
const chatId = "123e4567-e89b-42d3-a456-426614174000";
const xlsxMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const folderMime = "application/vnd.google-apps.folder";

function driveMock() {
  const files = new Map([
    [rootId, { id: rootId, name: "DBIT", mimeType: folderMime, parents: [] }],
    [inputId, { id: inputId, name: "Input", mimeType: folderMime, parents: [rootId] }],
    [outputId, { id: outputId, name: "Output", mimeType: folderMime, parents: [rootId] }],
    [outsideId, { id: outsideId, name: "Outside", mimeType: folderMime, parents: [] }],
    [sourceId, { id: sourceId, name: "source.xlsx", mimeType: xlsxMime, parents: [inputId], size: "4" }],
    ["notesFile001", { id: "notesFile001", name: "notes.txt", mimeType: "text/plain", parents: [inputId] }],
  ]);
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    assert.equal(init.headers?.Authorization, "Bearer test-access");
    if (url.pathname === "/drive/v3/files") {
      const parent = url.searchParams.get("q")?.match(/'([^']+)' in parents/u)?.[1];
      return Response.json({ files: [...files.values()].filter((file) => file.parents?.includes(parent)) });
    }
    if (url.pathname.startsWith("/upload/drive/v3/files")) {
      const generated = {
        id: "generatedFile001",
        name: "mapped.xlsx",
        webViewLink: "https://drive.google.com/file/d/generatedFile001/view",
        parents: [outputId],
        mimeType: xlsxMime,
        appProperties: { workspaceGeneratedBy: "whatsapp-docs-bot", workspaceChatId: chatId },
      };
      files.set(generated.id, generated);
      return Response.json(generated);
    }
    const id = decodeURIComponent(url.pathname.split("/").pop());
    const file = files.get(id);
    if (!file) return Response.json({ error: "not found" }, { status: 404 });
    if (init.method === "PATCH") {
      Object.assign(file, JSON.parse(init.body));
      return Response.json(file);
    }
    if (url.searchParams.get("alt") === "media") return new Response(new Uint8Array([1, 2, 3, 4]));
    return Response.json(file);
  };
  return { fetchImpl, calls, files };
}

test("workspace folder and spreadsheet listing stays within configured institute parent", async () => {
  const mock = driveMock();
  const folders = await listWorkspaceFolders(rootId, "test-access", { fetchImpl: mock.fetchImpl });
  assert.deepEqual(folders.map((folder) => folder.id).sort(), [inputId, outputId]);
  const files = await listWorkspaceSpreadsheets(inputId, rootId, "test-access", { fetchImpl: mock.fetchImpl });
  assert.deepEqual(files.map((file) => file.id), [sourceId]);
  await assert.rejects(
    listWorkspaceSpreadsheets(outsideId, rootId, "test-access", { fetchImpl: mock.fetchImpl }),
    /inside this institute's configured Drive parent/u,
  );
});

test("workspace spreadsheet download validates direct input-folder membership", async () => {
  const mock = driveMock();
  const result = await downloadWorkspaceSpreadsheet(sourceId, inputId, rootId, "test-access", {
    fetchImpl: mock.fetchImpl,
  });
  assert.deepEqual([...result.bytes], [1, 2, 3, 4]);
  assert.equal(result.name, "source.xlsx");
  await assert.rejects(
    downloadWorkspaceSpreadsheet(sourceId, outputId, rootId, "test-access", { fetchImpl: mock.fetchImpl }),
    /not in the configured input folder/u,
  );
});

test("workspace output upload is tagged and only that chat's generated file can be trashed", async () => {
  const mock = driveMock();
  const result = await uploadWorkspaceSpreadsheet(
    outputId, rootId, chatId, "mapped.xlsx", Buffer.from([1, 2, 3]), "test-access",
    { fetchImpl: mock.fetchImpl },
  );
  assert.equal(result.id, "generatedFile001");
  await assert.rejects(
    trashWorkspaceOutput(result.id, rootId, "123e4567-e89b-42d3-a456-426614174001", "test-access", {
      fetchImpl: mock.fetchImpl,
    }),
    /not this chat's generated output/u,
  );
  assert.equal(mock.files.get(result.id).trashed, undefined);
  await trashWorkspaceOutput(result.id, rootId, chatId, "test-access", { fetchImpl: mock.fetchImpl });
  assert.equal(mock.files.get(result.id).trashed, true);
});
