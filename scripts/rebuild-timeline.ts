// Run once at the publication-time cutover with API and worker writers stopped.
// Also resets every publication's sort_at to timeline_at.
import { closeDb } from "@aihot/backend/db";
import { rebuildPublicationTimeline } from "@aihot/backend/publication/publish";

try {
  console.log(await rebuildPublicationTimeline());
} finally {
  await closeDb();
}
