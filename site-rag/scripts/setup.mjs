// One-time Cloudflare setup, safe to re-run. Order matters:
//   1. D1 database (+ write its id into wrangler.jsonc)
//   2. Vectorize index (1024 dims, cosine) for @cf/baai/bge-m3
//   3. Metadata index on college_id - BEFORE any vector is inserted, or those vectors are not filterable
//   4. D1 migrations
//   5. Deploy the Worker, then set SITE_RAG_TOKEN (printed once; put the same value in Netlify)
// Needs `npx wrangler login` first, or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID in the environment.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wranglerBin = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const configPath = path.join(root, "wrangler.jsonc");
const DB = "college-site-rag";
const INDEX = "college-site-rag";

function wrangler(args, { capture = false, input, allowFail = false } = {}) {
  console.log(`> wrangler ${args.join(" ")}`);
  const result = spawnSync(process.execPath, [wranglerBin, ...args], {
    cwd: root,
    encoding: "utf8",
    input,
    stdio: capture || input ? ["pipe", "pipe", "pipe"] : "inherit",
    env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
  });
  if (result.status !== 0 && !allowFail) {
    if (capture) console.error(result.stdout, result.stderr);
    throw new Error(`wrangler ${args[0]} ${args[1] || ""} failed`);
  }
  return { ok: result.status === 0, out: `${result.stdout || ""}${result.stderr || ""}` };
}

const jsonFrom = (text) => JSON.parse(text.slice(Math.min(...["[", "{"].map((c) => text.indexOf(c)).filter((i) => i >= 0))));

// 1. D1
let databases = jsonFrom(wrangler(["d1", "list", "--json"], { capture: true }).out);
if (!databases.some((d) => d.name === DB)) {
  wrangler(["d1", "create", DB], { capture: true });
  databases = jsonFrom(wrangler(["d1", "list", "--json"], { capture: true }).out);
}
const found = databases.find((d) => d.name === DB);
const databaseId = found.uuid || found.database_id || found.id;
const config = fs.readFileSync(configPath, "utf8");
if (config.includes("REPLACE_WITH_DATABASE_ID")) {
  fs.writeFileSync(configPath, config.replace("REPLACE_WITH_DATABASE_ID", databaseId));
  console.log(`wrote database_id ${databaseId} to wrangler.jsonc`);
}

// 2. Vectorize index
if (!wrangler(["vectorize", "get", INDEX, "--json"], { capture: true, allowFail: true }).ok) {
  wrangler(["vectorize", "create", INDEX, "--dimensions=1024", "--metric=cosine"]);
}

// 3. Metadata index on college_id (must exist before vectors are inserted)
const metaIndexes = wrangler(["vectorize", "list-metadata-index", INDEX, "--json"], { capture: true, allowFail: true }).out;
if (!/"college_id"/.test(metaIndexes)) {
  wrangler(["vectorize", "create-metadata-index", INDEX, "--propertyName=college_id", "--type=string"]);
}

// 4. Tables
wrangler(["d1", "migrations", "apply", DB, "--remote"], { input: "y\n" });

// 5. Deploy + shared secret
wrangler(["deploy"]);
const tokenFile = path.join(root, ".site-rag-token");
if (!fs.existsSync(tokenFile)) {
  const token = randomBytes(32).toString("hex");
  wrangler(["secret", "put", "SITE_RAG_TOKEN"], { input: `${token}\n` });
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  console.log(`\nSITE_RAG_TOKEN saved to ${tokenFile} (git-ignored).`);
  console.log("Set the same value as SITE_RAG_TOKEN in Netlify, and SITE_RAG_URL to the workers.dev URL printed above.");
}
console.log("\nSetup complete.");
