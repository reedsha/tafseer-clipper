/**
 * Project-flow E2E: resume a seeded `.tafseer` auto-save at Step 2, approve a
 * clip, split a Thai cue at the caret with Ctrl+Enter in Step 3, inspect the
 * Step 4 queue metadata, and drive a mocked `/render-batch` SSE stream to
 * completion.
 *
 * Only external work is mocked (render). `/health` and the app itself are real;
 * `/discover-clips` is never called because Step 2 is user-triggered and the
 * seeded project already has two clips.
 */

import { expect, test } from "@playwright/test";

import {
  CLIP1_ID,
  EXPECTED_FILE_NAME,
  PROJECT,
  PROJECT_NAME,
  SSE_RENDER_BODY,
  THAI_CUE,
  seedProjectFile,
  seedResumableProject,
} from "./fixtures";

test.describe("project flow", () => {
  test("resume, approve, split a cue, and render a mocked batch", async ({ page }) => {
    await seedResumableProject(page);
    await page.goto("/");

    /* ------------------------------ resume ------------------------------ */
    // The app opens with the sessions sidebar on the left.
    const sidebar = page.getByRole("complementary", { name: "Sessions" });
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole("button", { name: new RegExp(PROJECT_NAME) }).first().click();

    await expect(page.getByRole("heading", { name: "Find clips" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Approved", exact: true })).toHaveCount(0);

    /* --------------------------- approve a clip -------------------------- */
    await page.getByRole("button", { name: "Approve", exact: true }).first().click();
    await expect(page.getByRole("button", { name: "Approved", exact: true }).first()).toBeVisible();

    /* ----------------------- Step 3: split a cue ------------------------- */
    await page.getByRole("button", { name: /3\. Subtitles/ }).click();
    await expect(page.getByRole("heading", { name: "Subtitles" })).toBeVisible();

    const thaiFields = page.locator('textarea[lang="th"]');
    await expect(thaiFields).toHaveCount(1);

    const thai = thaiFields.first();
    await thai.fill(THAI_CUE);
    const full = await thai.inputValue();
    expect(full.length).toBeGreaterThan(4);

    // Put the caret in the middle of the line, then Ctrl+Enter splits there.
    await thai.evaluate((element, offset) => {
      const field = element as HTMLTextAreaElement;
      field.focus();
      field.setSelectionRange(offset, offset);
    }, Math.floor(full.length / 2));
    await page.keyboard.press("Control+Enter");

    // The deck shows one line at a time: two rows exist, and the halves are
    // read by opening each row in turn.
    const cueRows = page.locator("[data-cue-row]");
    await expect(cueRows).toHaveCount(2);
    await expect(thaiFields).toHaveCount(1);

    await cueRows.nth(0).getByRole("button", { name: "Subtitle line 1" }).click();
    const firstHalf = await page.locator('textarea[lang="th"]').inputValue();
    await cueRows.nth(1).getByRole("button", { name: "Subtitle line 2" }).click();
    const secondHalf = await page.locator('textarea[lang="th"]').inputValue();
    expect(firstHalf + secondHalf).toBe(full);
    expect(firstHalf.length).toBeGreaterThan(0);
    expect(secondHalf.length).toBeGreaterThan(0);

    /* ---------------------- Step 4: queue metadata ----------------------- */
    await page.getByRole("button", { name: "Continue to export" }).click();
    await expect(page.getByRole("heading", { name: "Export", exact: true })).toBeVisible();

    const queueRow = page.locator("li").filter({ hasText: "The patience of Ayyub" }).first();
    await expect(queueRow).toBeVisible();
    await expect(queueRow.getByText(EXPECTED_FILE_NAME)).toBeVisible();
    await expect(queueRow.getByText("9:16 Vertical")).toBeVisible();
    await expect(queueRow.getByText("Blur fill")).toBeVisible();
    await expect(queueRow.getByText("2 lines")).toBeVisible();
    await expect(queueRow.getByText("Queued", { exact: true })).toBeVisible();

    /* -------------------- mocked /render-batch SSE ----------------------- */
    // The browser origin is the Vite preview, not the sidecar: fulfil with CORS
    // headers (and answer the JSON preflight) so the app's fetch is not blocked.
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
      await route.fulfill({
        status: 200,
        headers: {
          ...corsHeaders,
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
        body: SSE_RENDER_BODY,
      });
    });

    await page.getByRole("button", { name: "Render 1 clip" }).click();

    // The mocked stream must drive the UI to the completed state.
    await expect(page.getByText("Batch rendered")).toBeVisible();
    await expect(queueRow.getByText("Rendered", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Render again" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open folder" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy path" })).toBeVisible();
    // No clip may be left queued after the terminal `done` event.
    await expect(page.getByText("Queued", { exact: true })).toBeHidden();
  });

  test("Step 3 preset changes affect open sessions and Step 4 output folder stays editable", async ({
    page,
  }) => {
    await seedResumableProject(page);
    await page.goto("/");

    const sidebar = page.getByRole("complementary", { name: "Sessions" });
    await sidebar.getByRole("button", { name: new RegExp(PROJECT_NAME) }).first().click();
    await expect(page.getByRole("heading", { name: "Find clips" })).toBeVisible();

    await page.getByRole("button", { name: "Approve", exact: true }).first().click();
    await expect(page.getByRole("button", { name: "Approved", exact: true }).first()).toBeVisible();

    await page.getByRole("button", { name: /3\. Subtitles/ }).click();
    await expect(page.getByRole("heading", { name: "Subtitles" })).toBeVisible();

    // Switch style preset in Step 3 popover and verify the open session adopts it.
    await page.getByRole("button", { name: "Studio default" }).click();
    await page.getByRole("combobox", { name: "Subtitle style" }).click();
    await page.getByRole("option", { name: "Clean white on dark" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Clean white on dark" })).toBeVisible();

    // Continue to Step 4 and verify output folder allows spaces & backslashes and normalizes on blur.
    await page.getByRole("button", { name: "Continue to export" }).click();
    await expect(page.getByRole("heading", { name: "Export", exact: true })).toBeVisible();
    const outputInput = page.getByLabel("Output folder");
    await outputInput.fill("C:\\My Clips\\");
    await expect(outputInput).toHaveValue("C:\\My Clips\\");
    await outputInput.blur();
    await expect(outputInput).toHaveValue("C:\\My Clips");
  });

  test("Step 4 displays failed persisted renders as Failed with error detail", async ({
    page,
  }) => {
    await seedProjectFile(page, {
      ...PROJECT,
      step: 4,
      clips: PROJECT.clips.map((clip, index) =>
        index === 0 ? { ...clip, approved: true } : clip,
      ),
      renders: {
        [CLIP1_ID]: {
          status: "error",
          renderedAt: 1700000000000,
          outputPath: null,
          srtPath: null,
          encoder: null,
          detail: "Disk full during previous batch",
        },
      },
    });
    await page.goto("/");

    const sidebar = page.getByRole("complementary", { name: "Sessions" });
    await sidebar.getByRole("button", { name: new RegExp(PROJECT_NAME) }).first().click();
    await expect(page.getByRole("heading", { name: "Export", exact: true })).toBeVisible();

    const queueRow = page.locator("li").filter({ hasText: "The patience of Ayyub" }).first();
    await expect(queueRow.getByText("Failed", { exact: true })).toBeVisible();
    await expect(queueRow.getByText("Disk full during previous batch")).toBeVisible();
  });
});
