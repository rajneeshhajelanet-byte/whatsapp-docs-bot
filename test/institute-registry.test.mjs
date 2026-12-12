import test from "node:test";
import assert from "node:assert/strict";
import {
  getInstituteRegistry,
  getKnowledgeSourceKey,
} from "../netlify/functions/lib/data.mjs";

test("loads college names and independent knowledge sources from the config", async () => {
  const registry = await getInstituteRegistry();
  const dbit = registry.colleges.find((college) => college.code === "DBIT");
  assert.equal(dbit.name, "Don Bosco Institute of Technology, Kurla (Mumbai)");
  assert.equal(dbit.knowledgeSource, "docs/DBIT");
  assert.deepEqual(dbit.branches, [
    "Computer Engineering",
    "Information Technology",
    "Electronics & Telecommunication",
    "Mechanical Engineering",
  ]);
  assert.equal(getKnowledgeSourceKey(dbit.knowledgeSource), "DBIT");
  assert.equal(registry.googleDriveSources.DBIT.folderId, "1q6zH3cunkFUh1dkBh460ou0f-TvDa7fO");
  assert.equal(registry.googleDriveSources.NARAYANA.folderId, "14B5a5oI-yZ3UWsw44u5AhnkY86TfkCXU");
  assert.equal(registry.googleDriveSources.NARAYANA.permissionConfirmed, true);
});

test("rejects knowledge-source paths outside docs", () => {
  assert.throws(() => getKnowledgeSourceKey("../secrets"));
  assert.throws(() => getKnowledgeSourceKey("docs/../secrets"));
  assert.throws(() => getKnowledgeSourceKey("docs/DBIT/fee files"));
});
