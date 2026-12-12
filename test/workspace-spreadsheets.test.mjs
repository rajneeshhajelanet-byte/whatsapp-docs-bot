import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import {
  generateWorkspaceSpreadsheet,
  inspectWorkspaceSpreadsheet,
  previewWorkspaceMapping,
} from "../netlify/functions/lib/workspace-spreadsheets.mjs";

async function workbookBytes(name, headers, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(name);
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

const sourceBytesPromise = workbookBytes("Marks", ["Roll Number", "Marks Obtained", "Student Name"], [
  ["A-01", 88, "Anita"],
  ["A-02", 74, "Bimal"],
]);
const targetBytesPromise = workbookBytes("Results", ["Student ID", "Final Marks"], [
  ["A-01", ""],
  ["A-02", ""],
  ["A-03", ""],
]);
const mapping = {
  sourceKey: "Roll Number",
  targetKey: "Student ID",
  mappings: [
    { sourceColumn: "Marks Obtained", targetColumn: "Final Marks" },
    { sourceColumn: "Student Name", targetColumn: "Name from source" },
  ],
};

test("spreadsheet inspection returns headers and row counts without row values", async () => {
  const [sourceBytes] = await Promise.all([sourceBytesPromise]);
  assert.deepEqual(await inspectWorkspaceSpreadsheet(sourceBytes), [{
    sheetName: "Marks",
    headers: ["Roll Number", "Marks Obtained", "Student Name"],
    rows: 2,
  }]);
});

test("mapping preview joins by key and reports unmatched destination rows", async () => {
  const [sourceBytes, targetBytes] = await Promise.all([sourceBytesPromise, targetBytesPromise]);
  const preview = await previewWorkspaceMapping({
    sourceBytes,
    targetBytes,
    sourceSheetName: "Marks",
    targetSheetName: "Results",
    mapping,
  });
  assert.equal(preview.matchedRows, 2);
  assert.equal(preview.unmatchedRows, 1);
  assert.deepEqual(preview.preview[0], {
    targetRow: 2,
    key: "A-01",
    values: [
      { column: "Final Marks", value: 88 },
      { column: "Name from source", value: "Anita" },
    ],
  });
});

test("confirmed mapping updates destination workbook and leaves unmatched row intact", async () => {
  const [sourceBytes, targetBytes] = await Promise.all([sourceBytesPromise, targetBytesPromise]);
  const generated = await generateWorkspaceSpreadsheet({
    sourceBytes,
    targetBytes,
    sourceSheetName: "Marks",
    targetSheetName: "Results",
    mapping,
  });
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(generated.bytes);
  const sheet = output.getWorksheet("Results");
  assert.equal(sheet.getCell("B2").value, 88);
  assert.equal(sheet.getCell("C2").value, "Anita");
  assert.equal(sheet.getCell("B3").value, 74);
  assert.equal(sheet.getCell("C3").value, "Bimal");
  assert.equal(sheet.getCell("B4").value, "");
  assert.equal(generated.matchedRows, 2);
  assert.equal(generated.unmatchedRows, 1);
});

test("duplicate source match keys are rejected instead of silently choosing a row", async () => {
  const sourceBytes = await workbookBytes("Marks", ["Roll Number", "Marks"], [
    ["A-01", 88],
    ["A-01", 90],
  ]);
  const targetBytes = await workbookBytes("Results", ["Student ID", "Final Marks"], [["A-01", ""]]);
  await assert.rejects(previewWorkspaceMapping({
    sourceBytes,
    targetBytes,
    sourceSheetName: "Marks",
    targetSheetName: "Results",
    mapping: {
      sourceKey: "Roll Number",
      targetKey: "Student ID",
      mappings: [{ sourceColumn: "Marks", targetColumn: "Final Marks" }],
    },
  }), /duplicate match key/u);
});

test("ambiguous headers are rejected before mapping", async () => {
  const sourceBytes = await workbookBytes("Marks", ["Roll Number", "Roll Number"], [["A-01", "A-01"]]);
  await assert.rejects(inspectWorkspaceSpreadsheet(sourceBytes), /duplicate column headers/u);
});
