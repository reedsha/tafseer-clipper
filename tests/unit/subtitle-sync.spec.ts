import { expect, test } from "@playwright/test";

import { buildCuesFromTranscript } from "../../src/lib/subtitleCues";
import { resolveSplitTiming, resolveTextSplitOffsetForTime } from "../../src/lib/subtitleTiming";

test.describe("subtitle-to-speaker sync", () => {
  test("resolveSplitTiming maps multi-cue segment midpoints without skew", () => {
    const longSegText =
      "ความอดทนเป็นครึ่งหนึ่งของความศรัทธาและการอดกลั้นเป็นประตูสู่ความสำเร็จในชีวิตของมุสลิมทุกคนที่ยึดมั่นในคำสอนของอัลลอฮฺอย่างแท้จริงในทุกวันของชีวิตนี้";
    const segments = [{ id: 0, start: 10.0, end: 20.0, text: longSegText, language: "th" }];
    const cues = buildCuesFromTranscript(segments, {
      clipStart: 10.0,
      clipEnd: 20.0,
      maxCharsPerLine: 40,
      maxLines: 2,
    });
    expect(cues.length).toBeGreaterThanOrEqual(2);

    const c0 = cues[0];
    const t0 = c0.thai.replace(/\n/g, "");
    const mid0 = Math.floor(t0.length / 2);
    const res0 = resolveSplitTiming({
      cueStart: c0.start,
      cueEnd: c0.end,
      clipStart: 10.0,
      field: "thai",
      firstText: t0.slice(0, mid0),
      secondText: t0.slice(mid0),
      segments,
    });
    expect(res0).not.toBeNull();
    const expected0 = (c0.start + c0.end) * 0.5;
    expect(Math.abs((res0?.mid ?? 0) - expected0)).toBeLessThan(0.5);

    const c1 = cues[1];
    const t1 = c1.thai.replace(/\n/g, "");
    const mid1 = Math.floor(t1.length / 2);
    const res1 = resolveSplitTiming({
      cueStart: c1.start,
      cueEnd: c1.end,
      clipStart: 10.0,
      field: "thai",
      firstText: t1.slice(0, mid1),
      secondText: t1.slice(mid1),
      segments,
    });
    expect(res1).not.toBeNull();
    const expected1 = (c1.start + c1.end) * 0.5;
    expect(Math.abs((res1?.mid ?? 0) - expected1)).toBeLessThan(0.5);
  });

  test("resolveSplitTiming tolerates edited Thai combining marks", () => {
    const segments = [
      {
        id: 0,
        start: 0.0,
        end: 4.0,
        text: "ความอดทนเป็นครึ่งหนึ่ง",
        language: "th",
        words: [
          { text: "ความอดทน", start: 0.0, end: 1.0 },
          { text: "เป็นครึ่งหนึ่ง", start: 2.0, end: 4.0 },
        ],
      },
    ];
    // Edit tone mark on ครึ่ง -> ครึง (removed mai ek)
    const res = resolveSplitTiming({
      cueStart: 0.0,
      cueEnd: 4.0,
      clipStart: 0.0,
      field: "thai",
      firstText: "ความอดทน",
      secondText: "เป็นครึงหนึ่ง",
      segments,
    });
    expect(res).not.toBeNull();
    expect(res?.method).toBe("words");
    expect(res?.firstEnd).toBe(1.0);
    expect(res?.secondStart).toBe(2.0);
  });

  test("resolveTextSplitOffsetForTime ignores adjacent segments within 0.15s", () => {
    const adjSegments = [
      {
        id: 0,
        start: 0.0,
        end: 4.95,
        text: "นี่คือประโยคก่อนหน้าที่ยาวมากมากมากมากมากมากมากมากมากมาก",
        language: "th",
      },
      { id: 1, start: 5.0, end: 8.0, text: "ประโยคตรงกลางที่สั้นกว่า", language: "th" },
      {
        id: 2,
        start: 8.05,
        end: 13.0,
        text: "นี่คือประโยคถัดไปที่ยาวมากมากมากมากมากมากมากมากมากมาก",
        language: "th",
      },
    ];
    const midText = adjSegments[1].text;
    const offsetEarly = resolveTextSplitOffsetForTime({
      cueStart: 5.0,
      cueEnd: 8.0,
      clipStart: 0,
      playhead: 5.3,
      field: "thai",
      text: midText,
      segments: adjSegments,
    });
    const offsetLate = resolveTextSplitOffsetForTime({
      cueStart: 5.0,
      cueEnd: 8.0,
      clipStart: 0,
      playhead: 7.7,
      field: "thai",
      text: midText,
      segments: adjSegments,
    });
    // 10% into cue -> should be near start (<= 25% of text), not 38%
    expect(offsetEarly).toBeLessThanOrEqual(midText.length * 0.25);
    // 90% into cue -> should be near end (>= 75% of text), not 54%
    expect(offsetLate).toBeGreaterThanOrEqual(midText.length * 0.75);
  });

  test("resolveTextSplitOffsetForTime cuts a sub-cue at the cue-relative ratio", () => {
    const segments = [
      {
        id: 0,
        start: 0.0,
        end: 10.0,
        text: "ท่อนแรกของประโยคที่ยาวมากท่อนที่สองของประโยคที่ยาวมาก",
        language: "th",
      },
    ];
    const subCueText = "ท่อนที่สองของประโยคที่ยาวมาก";
    // Sub-cue covers [5.0, 10.0]; playhead at 7.5s is 50% of the sub-cue.
    const offset = resolveTextSplitOffsetForTime({
      cueStart: 5.0,
      cueEnd: 10.0,
      clipStart: 0.0,
      playhead: 7.5,
      field: "thai",
      text: subCueText,
      segments,
    });
    expect(offset).toBeGreaterThan(subCueText.length * 0.3);
    expect(offset).toBeLessThan(subCueText.length * 0.7);
  });

  test("buildCuesFromTranscript does not snowball-drift zero-duration words", () => {
    const wordSegments = [
      {
        id: 0,
        start: 0.0,
        end: 1.5,
        text: "อัลลอฮฺ ทรงเมตตา บ่าวของพระองค์ เสมอมา",
        language: "th",
        sentence_id: 0,
        words: [
          { text: "อัลลอฮฺ", start: 0.0, end: 0.0 },
          { text: "ทรงเมตตา", start: 0.2, end: 0.2 },
          { text: "บ่าวของพระองค์", start: 0.5, end: 0.5 },
          { text: "เสมอมา", start: 0.9, end: 1.5 },
        ],
      },
      {
        id: 1,
        start: 1.6,
        end: 3.0,
        text: "ประโยคที่สองเริ่มที่1.6วินาที",
        language: "th",
        sentence_id: 1,
      },
    ];
    const cues = buildCuesFromTranscript(wordSegments, {
      clipStart: 0,
      clipEnd: 6.0,
      maxCharsPerLine: 40,
      maxLines: 2,
    });
    expect(cues).toHaveLength(2);
    expect(cues[0].start).toBe(0);
    expect(cues[0].end).toBeLessThanOrEqual(1.55);
    expect(cues[1].start).toBeGreaterThanOrEqual(1.55);
    expect(cues[1].start).toBeLessThanOrEqual(1.7);
    expect(cues[1].end).toBeLessThanOrEqual(3.05);
  });
});
