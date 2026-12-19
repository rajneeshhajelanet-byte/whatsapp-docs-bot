import { WorkflowEntrypoint } from "cloudflare:workers";
import { LIMITS } from "./config.mjs";
import { crawlStep, finalizeRun, reindexStep, setupRun } from "./crawl.mjs";
import { runsFor } from "./runs.mjs";
import { forCollege } from "./store.mjs";

const RETRY = { retries: { limit: 3, delay: "30 seconds", backoff: "exponential" }, timeout: "30 minutes" };

/**
 * One run for one college. mode "crawl": crawl + index changed pages + delete removed ones.
 * mode "reindex": re-embed and re-upsert every stored chunk. mode "purge": delete everything
 * stored for the college (website removed in the admin page).
 */
export class CrawlWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { runId, collegeId, mode = "crawl" } = event.payload;
    try {
      if (mode === "reindex") {
        let afterId = "";
        let total = 0;
        for (let i = 0; i < LIMITS.maxSteps; i++) {
          const r = await step.do(`reindex-${i}`, RETRY, () => reindexStep(this.env, collegeId, afterId));
          afterId = r.afterId;
          total += r.count;
          if (r.done) break;
        }
        await step.do("finish", () => runsFor(this.env, collegeId).updateRun(runId, {
          status: "complete", stats: { reindexedChunks: total }, finished: true,
        }));
        return;
      }

      if (mode === "purge") {
        for (let i = 0; i < LIMITS.maxSteps; i++) {
          const left = await step.do(`purge-${i}`, RETRY, async () => {
            const store = forCollege(this.env, collegeId);
            const pages = (await store.listUnseen("")).slice(0, 50);
            for (const page of pages) await store.deletePage(page);
            return pages.length;
          });
          if (left < 50) break;
        }
        await step.do("finish", async () => {
          const runs = runsFor(this.env, collegeId);
          await runs.removeSite();
          await runs.updateRun(runId, { status: "complete", stats: { purged: true }, finished: true });
        });
        return;
      }

      let state = await step.do("setup", RETRY, () => setupRun(this.env, runId, collegeId));
      for (let i = 0; i < LIMITS.maxSteps; i++) {
        state = await step.do(`crawl-${i}`, RETRY, () => crawlStep(this.env, runId, collegeId, state));
        if (state.done) break;
      }
      await step.do("finalize", RETRY, () => finalizeRun(this.env, runId, collegeId));
    } catch (error) {
      await step.do("mark-failed", () => finalizeRun(this.env, runId, collegeId, {
        failed: true, error: String(error?.message || error).slice(0, 500),
      }));
      throw error;
    }
  }
}
