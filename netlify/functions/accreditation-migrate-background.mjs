import { getMigrationState, setMigrationState } from "./lib/accreditation-store.mjs";
import { authorizeMigration, runMigration } from "./lib/accreditation-migration.mjs";

export default async (request) => {
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  if (!(await authorizeMigration(body?.token))) return new Response("Unauthorized", { status: 401 });
  try {
    await runMigration();
  } catch (error) {
    console.error("Accreditation migration stopped", error.message);
    await setMigrationState({ ...(await getMigrationState()), status: "failed", error: error.message });
  }
  return new Response(null, { status: 202 });
};

export const config = { background: true };
