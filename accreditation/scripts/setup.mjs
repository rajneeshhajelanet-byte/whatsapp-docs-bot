// One-time Cloudflare setup for the accreditation Worker, safe to re-run.
//   1. D1 database (+ write its id into wrangler.jsonc) and migrations
//   2. Private R2 bucket (no public access is ever enabled)
//   3. Deploy, then generate ACCREDITATION_TOKEN and FILE_LINK_SECRET (saved to .accreditation-token)
//   4. Optional Google Drive storage, one of:
//      a. Own Drive (free Gmail):  put GDRIVE_OAUTH_CLIENT_ID / _CLIENT_SECRET / _REFRESH_TOKEN in
//         accreditation/.env (git-ignored), then:  npm run setup -- --drive-oauth
//         The refresh token must have ONLY the https://www.googleapis.com/auth/drive.file scope.
//      b. Workspace Shared Drive:  npm run setup -- --drive-key path/to/service-account.json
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

// 2. R2, only when wrangler.jsonc binds a bucket (private by default; never run
//    `r2 bucket dev-url enable` or attach a public domain). Without it, files go to Google Drive.
const usesR2 = fs.readFileSync(configPath, "utf8").split("\n").some((line) => /^\s*"r2_buckets"/.test(line));
if (usesR2) {
  if (!new RegExp(`\\b${BUCKET}\\b`).test(wrangler(["r2", "bucket", "list"], { capture: true }).out)) {
    wrangler(["r2", "bucket", "create", BUCKET]);
  }
} else {
  console.log("R2 is not bound in wrangler.jsonc: evidence files will use each college's Google Shared Drive.");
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
// 4a. Own Google Drive via OAuth (works with a personal Gmail). The values are read from the
//     git-ignored .env, checked against Google, and stored only as Cloudflare secrets.
if (process.argv.includes("--drive-oauth")) {
  const envFile = path.join(root, ".env");
  if (!fs.existsSync(envFile)) throw new Error(`Create ${envFile} with GDRIVE_OAUTH_CLIENT_ID, GDRIVE_OAUTH_CLIENT_SECRET and GDRIVE_OAUTH_REFRESH_TOKEN.`);
  process.loadEnvFile(envFile);
  const names = ["GDRIVE_OAUTH_CLIENT_ID", "GDRIVE_OAUTH_CLIENT_SECRET", "GDRIVE_OAUTH_REFRESH_TOKEN"];
  const values = Object.fromEntries(names.map((name) => [name, String(process.env[name] || "").trim().replace(/^["']|["']$/g, "")]));
  const missing = names.filter((name) => !values[name]);
  if (missing.length) throw new Error(`Missing in .env: ${missing.join(", ")}`);
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: values.GDRIVE_OAUTH_CLIENT_ID,
      client_secret: values.GDRIVE_OAUTH_CLIENT_SECRET, refresh_token: values.GDRIVE_OAUTH_REFRESH_TOKEN,
    }),
  });
  const token = await response.json().catch(() => ({}));
  if (!response.ok || !token.access_token) {
    throw new Error(`Google rejected the Drive login (${token.error || response.status}${token.error_description ? `: ${token.error_description}` : ""}). Check the client id/secret and create a new refresh token.`);
  }
  const scopes = String(token.scope || "").split(/\s+/);
  if (!scopes.includes("https://www.googleapis.com/auth/drive.file")) {
    throw new Error(`The refresh token has scope "${token.scope}". Create it with exactly https://www.googleapis.com/auth/drive.file`);
  }
  if (token.refresh_token_expires_in) {
    console.warn(`Warning: this refresh token expires in ${Math.round(token.refresh_token_expires_in / 86400)} days (the Google app is still in Testing). Publish the app to production and create a new token.`);
  }
  for (const name of names) wrangler(["secret", "put", name], { input: `${values[name]}\n` });
  console.log("\nGoogle Drive enabled: evidence files go to My Drive/NAAC Evidence/<college>/... of the account that signed in.");
  console.log("You can now remove the three GDRIVE_OAUTH_* lines from accreditation/.env; they live in Cloudflare secrets.");
}
console.log("\nSetup complete.");
