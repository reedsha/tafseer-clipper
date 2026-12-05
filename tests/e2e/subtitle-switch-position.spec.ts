/**
 * Step 3 toolbar stability E2E.
 *
 * The "Skip subtitles" switch must keep the exact same position whether
 * subtitles are on or off — the filter buttons (All / To check / Add line)
 * appear and disappear with the state, and at narrow panel widths they used to
 * push the switch onto a wrapped second line. The lines panel is forced narrow
 * via the persisted split so the regression case is exercised deterministically.
 */

import { expect, test } from "@playwright/test";

import { seedProjectFile } from "./fixtures";

const PROJECT_ID = "e2e-switch-pos-0000-4000-8000-000000000001";
const PROJECT_NAME = "Switch position lecture";
const CLIP_ID = "e2e-switch-pos-clip";

function makeStep3Project() {
  const now = Date.now();
  return {
    schemaVersion: 1,
    id: PROJECT_ID,
    name: PROJECT_NAME,
    sourcePath: "https://media.example/lecture.mp4",
    sourceFileName: "switch-position.mp4",
    duration: 20,
    step: 3,
    transcriptId: `${PROJECT_ID}-transcript`,
    transcript: {
      language: "th",
      segments: [
        { id: 0, start: 0, end: 3, text: "ประโยคแรกของบทเรียน", language: "th" },
        { id: 1, start: 4, end: 7, text: "ประโยคที่สองของบทเรียน", language: "th" },
      ],
    },
    audioPath: null,
    basePrompt: "",
    promptPresetId: null,
    sessionGuide: "",
    clips: [
      {
        id: CLIP_ID,
        title: "Clip one",
        rationale: "",
        start: 0,
        end: 10,
        speechStart: 0,
        speechEnd: 10,
        approved: true,
        createdAt: now,
      },
    ],
    selectedClipId: CLIP_ID,
    subtitles: {
      [CLIP_ID]: [
        { id: "cue-1", start: 0, end: 2, arabic: "", thai: "บรรทัดที่หนึ่ง" },
        { id: "cue-2", start: 4, end: 6, arabic: "", thai: "บรรทัดที่สอง" },
      ],
    },
    export: {
      resolution: "1080x1920",
      framing: "blur-fill",
      useNvenc: true,
      exportSrt: true,
      filenameTemplate: "{LectureName}_Clip{01}_{Title}.mp4",
      outputDir: null,
    },
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
  };
}

test("Skip subtitles switch keeps its position between on and off", async ({ page }) => {
  // A narrow window plus a narrow persisted split puts the lines panel near
  // its 340px minimum — the width where the filter buttons used to wrap the
  // switch onto a second line.
  await page.setViewportSize({ width: 1000, height: 720 });
  await seedProjectFile(page, makeStep3Project());
  await page.addInitScript(() => {
    if (window.location.protocol !== "http:") return;
    window.localStorage.setItem(
      "tafseer.step3.layout.v1",
      JSON.stringify({ "step3-lines": 35, "step3-preview": 65 }),
    );
  });
  await page.goto("/");
  await page
    .getByRole("complementary", { name: "Sessions" })
    .getByRole("button", { name: new RegExp(PROJECT_NAME) })
    .first()
    .click();
  await expect(page.getByRole("heading", { name: "Subtitles" })).toBeVisible();

  const skipSwitch = page.getByRole("switch", { name: "Skip subtitles" });
  await expect(skipSwitch).toBeVisible();
  await expect(page.locator("[data-cue-row]").first()).toBeVisible();

  // Subtitles ON: measure the switch.
  const onBox = await skipSwitch.boundingBox();
  expect(onBox).not.toBeNull();

  // Subtitles OFF (skipped): the switch must not move.
  await skipSwitch.click();
  await expect(page.getByText("Subtitles skipped for this clip")).toBeVisible();
  const offBox = await skipSwitch.boundingBox();
  expect(offBox).not.toBeNull();
  expect(Math.abs((offBox?.x ?? 0) - (onBox?.x ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((offBox?.y ?? 0) - (onBox?.y ?? 0))).toBeLessThanOrEqual(1);

  // Back ON: still the same spot.
  await skipSwitch.click();
  await expect(page.locator("[data-cue-row]").first()).toBeVisible();
  const backOnBox = await skipSwitch.boundingBox();
  expect(backOnBox).not.toBeNull();
  expect(Math.abs((backOnBox?.x ?? 0) - (onBox?.x ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((backOnBox?.y ?? 0) - (onBox?.y ?? 0))).toBeLessThanOrEqual(1);
});
