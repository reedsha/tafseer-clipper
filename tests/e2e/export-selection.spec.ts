/**
 * Step 4 render-queue selection E2E.
 *
 * The editor can pick which approved clips render: the batch payload carries
 * only the selected clips (renumbered by batch position), unselected rows stay
 * out of the job, and the selection survives a reload via the `.tafseer`
 * auto-save. Only `/render-batch` is mocked; the app and sidecar are real.
 */

import { expect, test, type Page } from "@playwright/test";

import {
  CLIP1_ID,
  PROJECT,
  PROJECT_ID,
  PROJECT_NAME,
} from "./fixtures";

const CLIP1_TITLE = "The patience of Ayyub";
const CLIP2_TITLE = "Charity in secret";

function approvedProject() {
  return {
    ...PROJECT,
    step: 4,
    clips: PROJECT.clips.map((clip) => ({ ...clip, approved: true })),
  };
}

/**
 * Like `seedProjectFile`, but the init script seeds only when the auto-save is
 * absent: a reload must read the app's own saved state, which is exactly what
 * the persistence test asserts.
 */
async function seedProjectOnce(page: Page, project: Record<string, unknown>): Promise<void> {
  const now = Date.now();
  const recent = {
    id: String(project.id),
    name: String(project.name),
    sourceFileName: (project.sourceFileName as string | null) ?? null,
    step: (project.step as number | undefined) ?? 1,
    duration: (project.duration as number | null) ?? null,
    clipCount: Array.isArray(project.clips) ? project.clips.length : 0,
    updatedAt: now,
  };
  const autosave = {
    format: "tafseer-project",
    schemaVersion: 1,
    app: "Tafseer Clipper",
    savedAt: new Date(now).toISOString(),
    project,
  };
  await page.addInitScript(
    (seed) => {
      if (window.location.protocol !== "http:") return;
      const key = `tafseer.autosave.v1.${seed.projectId}`;
      if (window.localStorage.getItem(key)) return;
      window.localStorage.setItem(
        "tafseer.projects.v1",
        JSON.stringify({ state: { recentProjects: [seed.recent] }, version: 2 }),
      );
      window.localStorage.setItem(key, JSON.stringify(seed.autosave));
    },
    { projectId: recent.id, recent, autosave },
  );
}

async function openSession(page: Page): Promise<void> {
  await page
    .getByRole("complementary", { name: "Sessions" })
    .getByRole("button", { name: new RegExp(PROJECT_NAME) })
    .first()
    .click();
  await expect(page.getByRole("heading", { name: "Export", exact: true })).toBeVisible();
}

interface CapturedRender {
  payload: Record<string, unknown> | null;
}

/**
 * A `/render-batch` mock that mirrors the submitted batch frame-for-frame
 * (start → clip_done per clip → done), so any subset drives the UI to "done".
 */
async function mockRenderBatch(page: Page, captured: CapturedRender): Promise<void> {
  await page.route("**/render-batch", async (route) => {
    const corsHeaders = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    };
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }
    captured.payload = JSON.parse(route.request().postData() || "{}") as Record<string, unknown>;
    const clips = Array.isArray(captured.payload.clips) ? captured.payload.clips : [];
    const body =
      [
        `event: start\ndata: ${JSON.stringify({
          job_id: "selection-job",
          status: "processing",
          progress: 0,
          clip_count: clips.length,
          output_dir: "C:/Users/Public/Tafseer/exports",
          clips: clips.map((_: unknown, index: number) => ({
            index,
            start: 0,
            end: 10,
            duration: 10,
            output_path: `C:/Users/Public/Tafseer/exports/clip_${index + 1}.mp4`,
            ass_path: null,
            srt_path: null,
          })),
        })}`,
        ...clips.map(
          (_: unknown, index: number) =>
            `event: clip_done\ndata: ${JSON.stringify({
              job_id: "selection-job",
              status: "processing",
              progress: (index + 1) / Math.max(1, clips.length),
              clip_index: index,
              clip_count: clips.length,
              encoder: "libx264",
              output_path: `C:/Users/Public/Tafseer/exports/clip_${index + 1}.mp4`,
              srt_path: null,
              duration: 10,
              elapsed: 0.3,
            })}`,
        ),
        `event: done\ndata: ${JSON.stringify({
          job_id: "selection-job",
          status: "completed",
          progress: 1,
          clip_count: clips.length,
          failed_clips: 0,
          rendered_clips: clips.length,
          elapsed: 0.5,
          output_dir: "C:/Users/Public/Tafseer/exports",
        })}`,
      ].join("\n\n") + "\n\n";
    await route.fulfill({
      status: 200,
      headers: { ...corsHeaders, "content-type": "text/event-stream", "cache-control": "no-cache" },
      body,
    });
  });
}

test.describe("export queue selection", () => {
  test("renders only the selected clips and renumbers the batch", async ({ page }) => {
    await seedProjectOnce(page, approvedProject());
    await page.goto("/");
    await openSession(page);

    const clip1Checkbox = page.getByRole("checkbox", {
      name: `Select ${CLIP1_TITLE} for rendering`,
    });
    const clip2Checkbox = page.getByRole("checkbox", {
      name: `Select ${CLIP2_TITLE} for rendering`,
    });
    const clip1Row = page.getByRole("main").locator("li").filter({ hasText: CLIP1_TITLE }).first();
    const clip2Row = page.getByRole("main").locator("li").filter({ hasText: CLIP2_TITLE }).first();

    // Default: every approved clip is selected.
    await expect(clip1Checkbox).toBeChecked();
    await expect(clip2Checkbox).toBeChecked();
    await expect(page.getByText("2/2")).toBeVisible();
    await expect(page.getByRole("button", { name: "Render 2 clips" })).toBeVisible();

    // Deselect clip 1: the batch becomes clip 2 alone, renumbered to Clip01.
    await clip1Checkbox.click();
    await expect(clip1Checkbox).not.toBeChecked();
    await expect(page.getByText("1/2")).toBeVisible();
    await expect(page.getByRole("button", { name: "Render 1 clip" })).toBeVisible();
    await expect(clip1Row.getByText("Not selected")).toBeVisible();
    await expect(clip1Row.getByText("Queued", { exact: true })).toHaveCount(0);
    await expect(
      clip2Row.getByText("Tafseer-Lecture-01_Clip01_Charity in secret.mp4"),
    ).toBeVisible();
    await expect(
      page.getByText("Tafseer-Lecture-01_Clip02_Charity in secret.mp4"),
    ).toHaveCount(0);

    const captured: CapturedRender = { payload: null };
    await mockRenderBatch(page, captured);
    await page.getByRole("button", { name: "Render 1 clip" }).click();
    await expect(page.getByText("Batch rendered")).toBeVisible();

    // The payload carries only the selected clip; history lands on its row.
    expect(captured.payload).not.toBeNull();
    const sentClips = captured.payload?.clips as Array<{ title: string }>;
    expect(sentClips).toHaveLength(1);
    expect(sentClips[0].title).toBe(CLIP2_TITLE);
    await expect(clip2Row.getByText("Rendered", { exact: true })).toBeVisible();
    await expect(clip1Row.getByText("Not selected")).toBeVisible();
    await expect(clip1Row.getByText("Queued", { exact: true })).toHaveCount(0);
    // Selection is editable again once the batch finished.
    await expect(clip1Checkbox).toBeEnabled();
  });

  test("select all / none controls the batch and the selection survives a reload", async ({
    page,
  }) => {
    await seedProjectOnce(page, approvedProject());
    await page.goto("/");
    await openSession(page);

    const clip1Checkbox = page.getByRole("checkbox", {
      name: `Select ${CLIP1_TITLE} for rendering`,
    });
    const clip2Checkbox = page.getByRole("checkbox", {
      name: `Select ${CLIP2_TITLE} for rendering`,
    });
    const selectAll = page.getByRole("checkbox", { name: "Select all clips for rendering" });

    // Keep only clip 1. The interval autosave is throttled (15s), but the
    // beforeunload flush writes the journal synchronously on reload — the
    // same path a real editor's restart takes.
    await clip2Checkbox.click();
    await expect(page.getByRole("button", { name: "Render 1 clip" })).toBeVisible();

    await page.reload();
    const saved = await page.evaluate((id) => {
      const raw = window.localStorage.getItem(`tafseer.autosave.v1.${id}`);
      return raw
        ? (JSON.parse(raw) as { project?: { export?: { selectedClipIds?: string[] | null } } })
        : null;
    }, PROJECT_ID);
    expect(saved?.project?.export?.selectedClipIds).toEqual([CLIP1_ID]);

    // The session restores the saved selection.
    await openSession(page);
    await expect(clip1Checkbox).toBeChecked();
    await expect(clip2Checkbox).not.toBeChecked();
    await expect(page.getByRole("button", { name: "Render 1 clip" })).toBeVisible();

    // Select all restores the full batch (stored as null = every approved clip).
    await selectAll.click();
    await expect(clip1Checkbox).toBeChecked();
    await expect(clip2Checkbox).toBeChecked();
    await expect(page.getByRole("button", { name: "Render 2 clips" })).toBeVisible();
    await expect(page.getByText("2/2")).toBeVisible();

    // Deselect all: nothing can render until a clip is picked again.
    await selectAll.click();
    await expect(clip1Checkbox).not.toBeChecked();
    await expect(clip2Checkbox).not.toBeChecked();
    await expect(page.getByText("0/2")).toBeVisible();
    await expect(page.getByRole("button", { name: "Render 0 clips" })).toBeDisabled();
    await expect(
      page.getByText("Select at least one clip in the queue to render."),
    ).toBeVisible();

    // And back to the full batch.
    await selectAll.click();
    await expect(page.getByRole("button", { name: "Render 2 clips" })).toBeEnabled();
  });
});
