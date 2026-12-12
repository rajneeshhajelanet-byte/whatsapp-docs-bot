const draftMetrics = [
  {
    id: "program-count",
    label: "Programs recorded",
    entityType: "programs",
    field: "program_name",
    operation: "count",
    requiredEvidenceTypes: ["approved-program-list"],
    cellAddress: "",
    owner: "IQAC coordinator",
    notes: "Draft - verify metric definition and evidence against the official version.",
  },
  {
    id: "pass-rate",
    label: "Pass percentage",
    entityType: "results",
    field: "pass_percent",
    operation: "percent",
    requiredEvidenceTypes: ["approved-results-summary"],
    cellAddress: "",
    owner: "Examination office",
    notes: "Draft - map the required cohort, denominator, and aggregation rule.",
  },
  {
    id: "placement-count",
    label: "Placement records",
    entityType: "placements",
    field: "company",
    operation: "count",
    requiredEvidenceTypes: ["placement-summary"],
    cellAddress: "",
    owner: "Placement cell",
    notes: "Draft - verify whether the official metric counts students, offers, or companies.",
  },
  {
    id: "event-count",
    label: "Events and extension activities",
    entityType: "events",
    field: "title",
    operation: "count",
    requiredEvidenceTypes: ["event-report", "attendance-proof"],
    cellAddress: "",
    owner: "Event organizer",
    notes: "Draft - verify event scope and required evidence types.",
  },
];

const frameworkNames = [
  ["NAAC-legacy-7-criteria", "NAAC Legacy 7 Criteria"],
  ["NAAC-binary-10-attributes", "NAAC Binary 10 Attributes"],
  ["NAAC-MBGL", "NAAC MBGL"],
  ["NBA-SAR", "NBA SAR"],
  ["NIRF", "NIRF"],
  ["AQAR", "AQAR"],
];

export const STARTER_FRAMEWORKS = frameworkNames.map(([code, name]) => ({
  id: `${code.toLowerCase()}-draft-v1`,
  code,
  name,
  version: "draft-v1",
  status: "draft",
  draftNotice: "Draft starter mapping. Verify every metric, cell, formula, and evidence requirement against the current official template/manual before use.",
  mappings: draftMetrics.map((metric) => ({ ...metric })),
  createdBy: "system-seed",
  createdAt: new Date(0).toISOString(),
}));

