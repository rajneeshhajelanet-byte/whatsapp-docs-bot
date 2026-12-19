// One-time Cloudflare setup for the accreditation Worker, safe to re-run.
//   1. D1 database (+ write its id into wrangler.jsonc) and migrations
//   2. Private R2 bucket (no public access is ever enabled)
//   3. Deploy, then generate ACCREDITATION_TOKEN and FILE_LINK_SECRET (saved to .accreditation-token)
//   4. Optional: GDRIVE_SERVICE_ACCOUNT from a key file:  npm run setup -- --drive-key path/to/key.json
// Needs `npx wrangler login` first, or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID in the environment.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const localWrangler = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const wranglerBin = fs.existsSync(localWrangler) ? localWrangler : path.join(root, "..", "site-rag", "node_modules", "wrangler", "bin", "wrangler.js");
const configPath = path.join(root, "wrangler.jsonc");
const DB = "college-accreditation";
const BUCKET = "college-evidence";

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
wrangler(["d1", "migrations", "apply", DB, "--remote"], { input: "y\n" });

// 2. R2 (private by default; never run `r2 bucket dev-url enable` or attach a public domain)
if (!new RegExp(`\\b${BUCKET}\\b`).test(wrangler(["r2", "bucket", "list"], { capture: true }).out)) {
  wrangler(["r2", "bucket", "create", BUCKET]);
}

// 3. Deploy + secrets
wrangler(["deploy"]);
const tokenFile = path.join(root, ".accreditation-token");
if (!fs.existsSync(tokenFile)) {
  const token = randomBytes(32).toString("hex");
  wrangler(["secret", "put", "ACCREDITATION_TOKEN"], { input: `${token}\n` });
  wrangler(["secret", "put", "FILE_LINK_SECRET"], { input: `${randomBytes(32).toString("hex")}\n` });
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  console.log(`\nACCREDITATION_TOKEN saved to ${tokenFile} (git-ignored).`);
  console.log("Set it as ACCREDITATION_TOKEN in Netlify, and ACCREDITATION_URL to the workers.dev URL printed above.");
}

// 4. Optional Google Drive service account
const keyArg = process.argv.indexOf("--drive-key");
if (keyArg > 0) {
  const keyPath = process.argv[keyArg + 1];
  const key = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  if (!key.client_email || !key.private_key) throw new Error(`${keyPath} is not a service account key file.`);
  wrangler(["secret", "put", "GDRIVE_SERVICE_ACCOUNT"], { input: `${JSON.stringify(key)}\n` });
  console.log(`\nGoogle Drive enabled. Add ${key.client_email} as "Content manager" on each college's Shared Drive.`);
  console.log("You can now delete the key file from this computer; it lives only in Cloudflare secrets.");
}
console.log("\nSetup complete.");
