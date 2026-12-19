export const AUDIT_RECORD_TYPES = [
  "academic_year",
  "programs",
  "students",
  "results",
  "placements",
  "higher_studies",
  "faculty",
  "events",
  "research_projects",
  "patents",
  "mous",
  "infrastructure",
  "finances",
  "extension_activities",
  "awards",
  "best_practices",
  "feedback_surveys",
];

// pending: created (by AI, import or a person), not yet checked
// staff_confirmed: the staff member confirmed the WhatsApp summary (still NOT approved)
// approved / rejected: decided by the NAAC (IQAC) coordinator or a college admin
export const RECORD_STATUSES = ["pending", "staff_confirmed", "approved", "rejected"];

export const AUDIT_RECORD_FIELDS = {
  academic_year: ["title", "start_date", "end_date", "description"],
  programs: ["program_name", "program_code", "degree", "intake", "department"],
  students: ["student_record_id", "program_code", "enrollment_year", "current_year"],
  results: ["program_code", "exam_year", "appeared", "passed", "pass_percent"],
  placements: ["program_code", "company", "package_lpa", "student_record_id", "placement_date"],
  higher_studies: ["program_code", "student_record_id", "institution", "course", "start_date"],
  faculty: ["name", "employee_id", "qualification", "experience_years", "publications", "fdps"],
  events: ["title", "event_type", "date", "organizer", "participants_count", "report"],
  research_projects: ["title", "principal_investigator", "funding_amount", "status"],
  patents: ["title", "inventors", "application_number", "grant_date", "status"],
  mous: ["partner", "purpose", "start_date", "end_date", "activities_count"],
  infrastructure: ["item_type", "name", "quantity", "capacity", "condition"],
  finances: ["category", "amount", "expenditure_date", "description"],
  extension_activities: ["title", "activity_type", "date", "organizer", "participants_count"],
  awards: ["title", "recipient", "awarding_body", "award_date", "level"],
  best_practices: ["title", "objective", "practice", "outcomes"],
  feedback_surveys: ["survey_name", "respondents", "responses_count", "summary"],
};

export function normalizeAcademicYear(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{4}$/.test(value)) {
    throw new Error("Academic year must use YYYY-YYYY, for example 2025-2026.");
  }
  const [start, end] = value.split("-").map(Number);
  if (end !== start + 1) throw new Error("Academic year must contain consecutive years.");
  return value;
}

export function validateAuditRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Audit record must be an object.");
  }
  if (!AUDIT_RECORD_TYPES.includes(input.entityType)) {
    throw new Error("Choose a supported accreditation record type.");
  }
  const collegeCode = typeof input.collegeCode === "string" ? input.collegeCode.toUpperCase() : "";
  if (!/^[A-Z0-9]{2,12}$/.test(collegeCode)) {
    throw new Error("A valid college code is required.");
  }
  if (!input.data || typeof input.data !== "object" || Array.isArray(input.data)) {
    throw new Error("Record data must be an object.");
  }
  const data = {};
  for (const [key, value] of Object.entries(input.data)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) continue;
    if (["string", "number", "boolean"].includes(typeof value) || value === null) {
      data[key] = value;
    } else if (Array.isArray(value) && value.length <= 100) {
      data[key] = value.map((item) => String(item).slice(0, 1000));
    }
  }
  const academicYear = normalizeAcademicYear(input.academicYear || input.academic_year);
  const createdBy = String(input.createdBy || input.created_by || "").slice(0, 100);
  return {
    ...input,
    collegeCode,
    college_code: collegeCode,
    academicYear,
    academic_year: academicYear,
    createdBy,
    created_by: createdBy,
    status: RECORD_STATUSES.includes(input.status) ? input.status : "pending",
    data,
    evidenceIds: Array.isArray(input.evidenceIds) ? [...new Set(input.evidenceIds.filter(
      (id) => typeof id === "string" && id.length <= 100,
    ))] : [],
  };
}
