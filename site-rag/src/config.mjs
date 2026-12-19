// Tunables for the crawler and the answer flow. Model names can be overridden with Worker vars.

export const CRAWLER_USER_AGENT = "CollegeSiteRAG/1.0 (+public college website indexing for the college chatbot)";

export const LIMITS = {
  minDelayMs: 1000, // wait at least this long between requests to a site (robots Crawl-delay wins if larger)
  fetchTimeoutMs: 30_000,
  maxHtmlBytes: 5 * 1024 * 1024,
  maxPdfBytes: 20 * 1024 * 1024, // Worker memory is 128 MB; PDF.js needs headroom
  maxImageBytes: 4 * 1024 * 1024,
  minImageBytes: 25 * 1024, // smaller images are icons/logos, not notices
  maxRedirects: 5,
  maxPagesPerSite: 3000, // html + pdf + image documents per crawl run
  maxOcrImagesPerRun: 300, // standalone images sent to the vision model per run
  maxOcrPagesPerPdf: 30, // scanned pages OCR'd per PDF
  scannedPageMinChars: 40, // a PDF page with less real text than this is treated as scanned
  ocrMaxSide: 1600, // scanned pages are downscaled to this many pixels on the long side
  itemsPerStep: 20, // queue items processed in one Workflow step
  stepWallBudgetMs: 6 * 60 * 1000, // stop taking new items in a step after this long
  maxSteps: 2000,
  chunkTokens: 500,
  chunkOverlapTokens: 60,
  topK: 5,
  embedBatch: 50,
  // Stale-page deletion guard: never delete more than this share of a site's pages in one run.
  maxDeleteRatio: 0.5,
};

export function models(env = {}) {
  return {
    embed: env.EMBED_MODEL || "@cf/baai/bge-m3", // 1024 dims, multilingual (English/Hindi/Marathi)
    vision: env.VISION_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct",
    chat: env.CHAT_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  };
}

export const NOT_ON_WEBSITE = "This information is not on the website.";

// Paths that hold logins or per-student records. Never crawled, whatever robots.txt allows.
export const DENY_PATH = /(^|[\/_.-])(login|log-in|signin|sign-in|logout|register|wp-admin|wp-login|admin|erp|moodle|lms|portal|student-?login|parent-?login|results?|marksheets?|grade-?cards?|merit-?lists?|admit-?cards?|hall-?tickets?|attendance|fee-?payment|pay-?fees?|payment)([\/_.-]|$)/i;

// File types that are never fetched.
export const SKIP_EXT = /\.(zip|rar|7z|gz|tar|exe|msi|apk|dmg|iso|mp3|mp4|m4a|wav|avi|mov|mkv|webm|wmv|flv|ppt|pptx|doc|docx|xls|xlsx|csv|odt|ods|css|js|json|xml|rss|ico|svg|woff2?|ttf|eot|gif|bmp|tiff?)$/i;

// Image file names / alt texts that suggest a notice or table worth OCR.
export const IMAGE_HINT = /(notice|fee|fees|circular|time-?table|schedule|admission|brochure|announcement|structure|syllabus|calendar|eligibility|scholarship|holiday|exam|intake|seat|course|programme|program|prospectus|poster)/i;
export const IMAGE_JUNK = /(logo|icon|sprite|favicon|avatar|thumb|placeholder|loader|spinner|arrow|bullet|bg[-_]|background|banner-bg|social)/i;
