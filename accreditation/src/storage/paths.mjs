/** Folder segments: <root>/<academic year>/<record type>/<record title>. Unsafe characters removed. */
export function evidenceFolder({ rootFolder = "NAAC Evidence", academicYear, entityType, title }) {
  const clean = (value, fallback) => String(value || fallback)
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100) || fallback;
  const year = /^(\d{4})-(\d{2})(\d{2})$/.test(String(academicYear || ""))
    ? String(academicYear).replace(/^(\d{4})-\d{2}(\d{2})$/, "$1-$2") // 2026-2027 -> 2026-27
    : academicYear;
  return [clean(rootFolder, "NAAC Evidence"), clean(year, "unsorted"), clean(entityType, "records"), clean(title, "untitled")];
}

export function safeFileName(name, fallback = "evidence") {
  const cleaned = String(name || fallback).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 150);
  return cleaned || fallback;
}
