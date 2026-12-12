import ExcelJS from "exceljs";

const MAX_ROWS = 25_000;
const MAX_COLUMNS = 200;
const MAX_MAPPINGS = 50;

function scalarCellValue(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    if ("result" in value) return scalarCellValue(value.result);
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || "").join("");
    if ("text" in value) return String(value.text || "");
    if ("hyperlink" in value) return String(value.text || value.hyperlink || "");
    return "";
  }
  return value;
}

function worksheetProfile(worksheet) {
  if (!worksheet || worksheet.rowCount > MAX_ROWS + 1 || worksheet.columnCount > MAX_COLUMNS) {
    throw new Error("Spreadsheet must have no more than 25,000 data rows and 200 columns per sheet.");
  }
  const headers = [];
  worksheet.getRow(1).eachCell({ includeEmpty: true }, (cell, column) => {
    headers[column - 1] = String(scalarCellValue(cell.value) ?? "").trim();
  });
  const normalized = headers.map((header) => header.toLocaleLowerCase());
  if (headers.length === 0 || headers.some((header) => !header)) {
    throw new Error(`Sheet "${worksheet.name}" must have a non-empty header in every used column on row 1.`);
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`Sheet "${worksheet.name}" has duplicate column headers; make each header unique.`);
  }
  return {
    sheetName: worksheet.name,
    headers,
    rows: Math.max(0, worksheet.rowCount - 1),
  };
}

export async function inspectWorkspaceSpreadsheet(bytes) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const profiles = workbook.worksheets.map(worksheetProfile);
  if (profiles.length === 0) throw new Error("Spreadsheet has no worksheets.");
  return profiles;
}

function findColumn(headers, name) {
  return headers.findIndex((header) => header === name);
}

function normalizeKey(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim().toLocaleLowerCase();
}

function extractRows(worksheet, width) {
  const rows = [];
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    rows.push(Array.from({ length: width }, (_, index) => scalarCellValue(row.getCell(index + 1).value)));
  }
  return rows;
}

async function loadWorkbooks(sourceBytes, targetBytes, sourceSheetName, targetSheetName) {
  const sourceWorkbook = new ExcelJS.Workbook();
  const targetWorkbook = new ExcelJS.Workbook();
  await Promise.all([sourceWorkbook.xlsx.load(sourceBytes), targetWorkbook.xlsx.load(targetBytes)]);
  const sourceSheet = sourceWorkbook.getWorksheet(sourceSheetName);
  const targetSheet = targetWorkbook.getWorksheet(targetSheetName);
  if (!sourceSheet || !targetSheet) throw new Error("The selected worksheet no longer exists in a source file.");
  const source = worksheetProfile(sourceSheet);
  const target = worksheetProfile(targetSheet);
  return { sourceWorkbook, targetWorkbook, sourceSheet, targetSheet, source, target };
}

function buildJoinIndex(sourceRows, sourceKeyIndex) {
  const byKey = new Map();
  for (let index = 0; index < sourceRows.length; index += 1) {
    const key = normalizeKey(sourceRows[index][sourceKeyIndex]);
    if (!key) continue;
    if (byKey.has(key)) throw new Error("Source sheet contains duplicate match keys. Resolve duplicates before mapping.");
    byKey.set(key, sourceRows[index]);
  }
  return byKey;
}

function validateMapping(mapping, source, target) {
  const sourceKeyIndex = findColumn(source.headers, mapping?.sourceKey);
  const targetKeyIndex = findColumn(target.headers, mapping?.targetKey);
  const mappings = mapping?.mappings;
  if (sourceKeyIndex < 0 || targetKeyIndex < 0) {
    throw new Error("Choose a valid match-key column in both spreadsheets.");
  }
  if (!Array.isArray(mappings) || mappings.length === 0 || mappings.length > MAX_MAPPINGS) {
    throw new Error("Choose between 1 and 50 source-to-output column mappings.");
  }
  const targets = new Set();
  const validMappings = mappings.map((item) => {
    const sourceIndex = findColumn(source.headers, item?.sourceColumn);
    if (sourceIndex < 0 || typeof item?.targetColumn !== "string" ||
        !item.targetColumn.trim() || item.targetColumn.length > 100) {
      throw new Error("Each mapping must use a valid source column and a non-empty output column name.");
    }
    const targetColumn = item.targetColumn.trim();
    const targetKey = targetColumn.toLocaleLowerCase();
    if (targets.has(targetKey)) throw new Error("Each output column can be mapped only once.");
    targets.add(targetKey);
    return { sourceIndex, targetColumn, sourceColumn: item.sourceColumn };
  });
  return { sourceKeyIndex, targetKeyIndex, mappings: validMappings };
}

export async function previewWorkspaceMapping({
  sourceBytes, targetBytes, sourceSheetName, targetSheetName, mapping,
}) {
  const { sourceSheet, targetSheet, source, target } = await loadWorkbooks(
    sourceBytes, targetBytes, sourceSheetName, targetSheetName,
  );
  const validated = validateMapping(mapping, source, target);
  const sourceRows = extractRows(sourceSheet, source.headers.length);
  const targetRows = extractRows(targetSheet, target.headers.length);
  const byKey = buildJoinIndex(sourceRows, validated.sourceKeyIndex);
  let matchedRows = 0;
  const samples = [];
  for (let index = 0; index < targetRows.length; index += 1) {
    const targetRow = targetRows[index];
    const key = normalizeKey(targetRow[validated.targetKeyIndex]);
    const sourceRow = key ? byKey.get(key) : undefined;
    if (!sourceRow) continue;
    matchedRows += 1;
    if (samples.length < 10) {
      samples.push({
        targetRow: index + 2,
        key: targetRow[validated.targetKeyIndex],
        values: validated.mappings.map((item) => ({
          column: item.targetColumn,
          value: sourceRow[item.sourceIndex],
        })),
      });
    }
  }
  return {
    sourceSheet: source.sheetName,
    targetSheet: target.sheetName,
    sourceRows: source.rows,
    targetRows: target.rows,
    matchedRows,
    unmatchedRows: target.rows - matchedRows,
    preview: samples,
  };
}

export async function generateWorkspaceSpreadsheet({
  sourceBytes, targetBytes, sourceSheetName, targetSheetName, mapping,
}) {
  const { targetWorkbook, sourceSheet, targetSheet, source, target } = await loadWorkbooks(
    sourceBytes, targetBytes, sourceSheetName, targetSheetName,
  );
  const validated = validateMapping(mapping, source, target);
  const sourceRows = extractRows(sourceSheet, source.headers.length);
  const byKey = buildJoinIndex(sourceRows, validated.sourceKeyIndex);
  const targetKeyColumn = validated.targetKeyIndex + 1;
  const outputColumns = validated.mappings.map(({ targetColumn }) => {
    let column = target.headers.findIndex((header) => header.toLocaleLowerCase() === targetColumn.toLocaleLowerCase()) + 1;
    if (column === 0) {
      column = target.headers.length + 1;
      targetSheet.getCell(1, column).value = targetColumn;
      target.headers.push(targetColumn);
    }
    return column;
  });
  let matchedRows = 0;
  for (let rowNumber = 2; rowNumber <= targetSheet.rowCount; rowNumber += 1) {
    const key = normalizeKey(scalarCellValue(targetSheet.getCell(rowNumber, targetKeyColumn).value));
    const sourceRow = key ? byKey.get(key) : undefined;
    if (!sourceRow) continue;
    matchedRows += 1;
    for (let index = 0; index < validated.mappings.length; index += 1) {
      const { sourceIndex } = validated.mappings[index];
      targetSheet.getCell(rowNumber, outputColumns[index]).value =
        scalarCellValue(sourceRow[sourceIndex]);
    }
  }
  const bytes = Buffer.from(await targetWorkbook.xlsx.writeBuffer());
  return { bytes, matchedRows, unmatchedRows: Math.max(0, target.rows - matchedRows) };
}
