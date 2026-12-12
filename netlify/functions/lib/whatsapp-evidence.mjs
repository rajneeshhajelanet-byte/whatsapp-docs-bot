import crypto from "node:crypto";
import exifr from "exifr";
import { getAuditUserByPhone, listAuditRecords, saveAuditEvidence, saveAuditRecord, appendAuditLog } from "./accreditation-store.mjs";
import { validateAuditRecord } from "./accreditation-model.mjs";

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const GRAPH_VERSION = process.env.GRAPH_API_VERSION || "v23.0";

function academicYearFor(date, caption) {
  const mentionedYear = String(caption).match(/\b(20\d{2})\b/);
  const year = mentionedYear ? Number(mentionedYear[1]) : date.getFullYear();
  const month = mentionedYear ? 6 : date.getMonth() + 1;
  const start = month >= 6 ? year : year - 1;
  return `${start}-${start + 1}`;
}

function normalizeCaption(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

async function readLimited(response) {
  const size = Number(response.headers.get("content-length") || 0);
  if (size > MAX_MEDIA_BYTES) throw new Error("Evidence exceeds the 10 MB limit.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Media download returned no content.");
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_MEDIA_BYTES) {
      await reader.cancel();
      throw new Error("Evidence exceeds the 10 MB limit.");
    }
    chunks.push(Buffer.from(value));
  }
  if (!total) throw new Error("Evidence file is empty.");
  return Buffer.concat(chunks, total);
}

async function extractExif(mimeType, bytes) {
  if (!mimeType.startsWith("image/")) return {};
  try {
    const metadata = await exifr.parse(bytes, {
      pick: ["DateTimeOriginal", "CreateDate", "GPSLatitude", "GPSLongitude"],
    }) || {};
    const gps = await exifr.gps(bytes);
    const capturedDate = metadata?.DateTimeOriginal || metadata?.CreateDate;
    return {
      ...(capturedDate instanceof Date && !Number.isNaN(capturedDate.getTime())
        ? { capturedAt: capturedDate.toISOString() }
        : {}),
      ...(Number.isFinite(gps?.latitude ?? metadata.latitude) ? { latitude: gps?.latitude ?? metadata.latitude } : {}),
      ...(Number.isFinite(gps?.longitude ?? metadata.longitude) ? { longitude: gps?.longitude ?? metadata.longitude } : {}),
    };
  } catch (error) {
    console.warn("WhatsApp evidence EXIF could not be read.", error.message);
    return {};
  }
}

function fileExtension(mimeType) {
  return ({
    "application/pdf": ".pdf",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
  })[mimeType];
}

function safeFilename(filename, caption, extension) {
  const value = String(filename || caption || "whatsapp-evidence")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .replace(/\.[^.]+$/, "")
    .slice(0, 100);
  return `${value || "whatsapp-evidence"}${extension}`;
}

export async function isStaffSender(sender) {
  const user = await getAuditUserByPhone(sender);
  return Boolean(user && user.role === "staff");
}

export async function fetchWhatsAppMedia(mediaId, declaredMimeType) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) throw new Error("WhatsApp media credentials are not configured.");
  const metadataResponse = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) },
  );
  if (!metadataResponse.ok) throw new Error(`WhatsApp media metadata request failed (${metadataResponse.status}).`);
  const metadata = await metadataResponse.json();
  if (Number(metadata.file_size) > MAX_MEDIA_BYTES) throw new Error("Evidence exceeds the 10 MB limit.");
  const downloadUrl = new URL(metadata.url);
  if (downloadUrl.protocol !== "https:" ||
    !(downloadUrl.hostname === "lookaside.fbsbx.com" || downloadUrl.hostname.endsWith(".fbcdn.net"))) {
    throw new Error("WhatsApp returned an untrusted media download URL.");
  }
  const mediaResponse = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!mediaResponse.ok) throw new Error(`WhatsApp media download failed (${mediaResponse.status}).`);
  const bytes = await readLimited(mediaResponse);
  const metadataMimeType = String(metadata.mime_type || "").split(";")[0].toLowerCase();
  const mimeType = ALLOWED_TYPES.has(metadataMimeType) ? metadataMimeType : declaredMimeType;
  if (!ALLOWED_TYPES.has(mimeType)) throw new Error("Only PDF, JPEG, PNG, and WebP evidence is accepted.");
  return { bytes, mimeType };
}

export async function receiveWhatsAppEvidence(message, sender) {
  const user = await getAuditUserByPhone(sender);
  if (!user || user.role !== "staff") {
    return { reply: "Only a registered college staff number can upload audit evidence. Please contact the college admin." };
  }
  const media = message.type === "image" ? message.image : message.document;
  const caption = String(media?.caption || "").trim();
  if (!media?.id || !caption) {
    return { reply: "Please send a PDF or image with an event caption, for example: Sports Day 2026." };
  }
  const declaredMimeType = String(media.mime_type || "").split(";")[0].toLowerCase();
  if (!ALLOWED_TYPES.has(declaredMimeType)) {
    return { reply: "Only PDF, JPEG, PNG, or WebP evidence is accepted." };
  }
  const { bytes, mimeType } = await fetchWhatsAppMedia(media.id, declaredMimeType);
  const exif = await extractExif(mimeType, bytes);
  const eventRecords = await listAuditRecords(user.collegeCode, { entityType: "events" });
  const normalized = normalizeCaption(caption);
  let record = eventRecords.find((item) =>
    normalizeCaption(item.data?.title) === normalized && !item.supersededBy);
  const capturedAt = exif.capturedAt || new Date().toISOString();
  if (!record) {
    record = validateAuditRecord({
      id: crypto.randomUUID(),
      collegeCode: user.collegeCode,
      academicYear: academicYearFor(new Date(capturedAt), caption),
      entityType: "events",
      data: {
        title: caption.slice(0, 200),
        event_type: "event",
        date: capturedAt.slice(0, 10),
        organizer: user.username,
      },
      createdBy: user.username,
      status: "pending",
      evidenceIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await saveAuditRecord(record);
  }
  const evidenceId = crypto.randomUUID();
  const evidence = {
    id: evidenceId,
    collegeCode: user.collegeCode,
    college_code: user.collegeCode,
    recordId: record.id,
    record_id: record.id,
    academicYear: record.academicYear,
    academic_year: record.academicYear,
    evidenceType: "event-report",
    evidence_type: "event-report",
    originalFilename: safeFilename(media.filename, caption, fileExtension(mimeType)),
    mimeType,
    size: bytes.byteLength,
    createdBy: user.username,
    created_by: user.username,
    createdAt: new Date().toISOString(),
    source: "whatsapp",
    status: "pending",
    containsStudentPersonalData: true,
    exif,
  };
  await saveAuditEvidence(evidence, bytes);
  record.evidenceIds = [...new Set([...(record.evidenceIds || []), evidenceId])];
  record.updatedAt = new Date().toISOString();
  await saveAuditRecord(record);
  await appendAuditLog({
    collegeCode: user.collegeCode,
    actor: user.username,
    action: "whatsapp-evidence-upload",
    recordId: record.id,
    evidenceId,
  });
  return {
    reply: `Evidence received for "${caption}". It is pending admin review.`,
  };
}
