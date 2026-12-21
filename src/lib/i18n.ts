/**
 * Lightweight UI string dictionary (PR-5 groundwork).
 *
 * No i18n dependency is added: messages live in a typed object, the English
 * values are the single source of truth for the key union, and Thai entries can
 * arrive incrementally (untranslated keys fall back to English). This keeps the
 * English UI byte-identical while making the first-run surface translatable.
 */

import { useCallback } from "react";

import { useSettingsStore } from "@/store/settingsStore";

export type Locale = "en" | "th";

const EN = {
  "common.retry": "Retry",
  "common.restart": "Restart the app",
  "common.copyDiagnostics": "Copy diagnostics",
  "common.cancel": "Cancel",

  "step1.eyebrow": "Step 1 of 4",
  "step1.title": "Add your lecture",
  "step1.subtitle":
    "Drop a long-form Tafseer lecture. We'll transcribe the Thai–Arabic audio and find clip-worthy moments for you.",
  "step1.clip.title": "Add your clip",
  "step1.clip.subtitle":
    "Drop a pre-clipped video. We'll transcribe the Thai–Arabic speech and take you straight to Subtitles.",

  "step1.mode.lecture.title": "Find clips & subtitle",
  "step1.mode.lecture.description": "Long lecture — pick clips, then add subtitles.",
  "step1.mode.subtitleOnly.title": "Subtitles only",
  "step1.mode.subtitleOnly.description":
    "Video is already clipped — transcribe and go straight to subtitles.",

  "step1.drop.dragging": "Release to load the lecture",
  "step1.drop.selected": "Lecture selected",
  "step1.drop.transcriptReady": "Transcript ready",
  "step1.drop.default": "Drop a lecture here",
  "step1.drop.hintDragging": "MP4, MOV or MKV",
  "step1.drop.hintSelected": "Ready for local transcription. Drop another file to replace it.",
  "step1.drop.hintTranscript":
    "The transcript is saved in this project. Continue to clip discovery, or replace the lecture.",
  "step1.drop.hintDefault":
    "MP4, MOV or MKV. Long-form Tafseer lectures are expected; audio stays on this machine.",
  "step1.clip.drop.dragging": "Release to load the clip",
  "step1.clip.drop.selected": "Clip selected",
  "step1.clip.drop.transcriptReady": "Clip ready for subtitles",
  "step1.clip.drop.default": "Drop your clip here",
  "step1.clip.drop.hintDragging": "MP4, MOV or MKV",
  "step1.clip.drop.hintSelected": "Ready for transcription. Drop another file to replace it.",
  "step1.clip.drop.hintTranscript":
    "The transcript is saved in this project. Continue to Subtitles, or replace the clip.",
  "step1.clip.drop.hintDefault":
    "MP4, MOV or MKV. Pre-clipped video expected; audio stays on this machine.",
  "step1.browse": "Browse files",
  "step1.change": "Change",

  "step1.transcript.title": "Transcript ready",
  "step1.transcript.continue": "Continue to clip discovery",
  "step1.transcript.replace": "Replace lecture",
  "step1.clip.transcript.continue": "Continue to subtitles",
  "step1.clip.transcript.replace": "Replace clip",
  "step1.transcript.exportAi": "Export for AI chat",
  "step1.transcript.exportAiHint":
    "Ask any chat AI to pick the clips, then import the result in Step 2.",
  "step1.transcript.exportAiSaved": "Brief saved",

  "step1.busy.title": "Extracting audio and transcribing…",
  "step1.busy.description":
    "Arabic recitation is checked automatically. Transcription runs in the background. Long lectures can take a few minutes - the app stays responsive.",

  "step1.transcribe.title": "Transcribe the lecture",
  "step1.transcribe.description":
    "We pull out the audio and transcribe the Thai–Arabic speech. Your glossary is applied to the transcript afterwards.",
  "step1.transcribe.cta": "Transcribe lecture & find clips",
  "step1.transcribe.chooseFirst": "Choose a lecture file first.",
  "step1.clip.transcribe.title": "Transcribe the clip",
  "step1.clip.transcribe.cta": "Transcribe & open subtitles",
  "step1.clip.transcribe.chooseFirst": "Choose a clip file first.",
  "step1.transcribe.downloadNote":
    "The first transcription on this computer downloads about 1.5 GB of AI files.",

  "step1.brief.title": "Initial prompt (clip finding)",
  "step1.brief.description": "The standing instructions the AI follows when finding clips. It decides how many clips to find and how long each one is; save your own presets and switch between them.",
  "step1.brief.edit": "Edit initial prompt",

  "step1.guide.title": "Additional prompt (optional)",
  "step1.guide.description": "Extra instructions for this uploaded lecture only — ignored when empty.",
  "step1.guide.placeholder":
    "Focus on stories of the Prophets and practical rulings; ignore the first 10 minutes of audio checks.",

  "step1.ai.title": "AI setup",
  "step1.ai.description": "Choose where each step runs.",
  "step1.ai.change": "Change AI settings",
  "step1.ai.downloadNote":
    "The first transcription on this computer downloads about 1.5 GB of AI files.",

  "step1.offline.title": "The processing engine didn't start.",
  "step1.offline.description":
    "Transcription needs the engine. Retry, or restart the app if this keeps happening.",

  "step1.privacy":
    "Audio, transcripts and clips stay on this machine unless Cloud mode is selected.",

  // Step 2 · Import from chat
  "step2.import.title": "Import clips from chat",
  "step2.import.description":
    "Paste the JSON reply from your chat AI. Clips arrive as proposals — review each one before approving.",
  "step2.import.placeholder":
    '{"clips": [{"start": 83.5, "end": 141.2, "title": "…", "rationale": "…"}]}',
  "step2.import.summary": "Showing {kept}/{total} clips",
  "step2.import.dropped": "{count} dropped",
  "step2.import.thinned":
    "Too many clips for this lecture — kept an even sample of {kept}.",
  "step2.import.overlap": "Overlaps an approved clip",
  "step2.import.clamped": "Times clamped to the lecture",
  "step2.import.import": "Import clips · {count}",
  "step2.import.noClips": "No usable clips found in this text.",
  "step2.import.added": "Added clips: {count}",
  "step2.import.failed": "Could not import clips",

  "settings.language": "Language",
  "settings.language.hint": "Interface language",
} as const;

export type MessageKey = keyof typeof EN;

/** Thai strings; missing keys fall back to English until reviewed. */
const TH: Partial<Record<MessageKey, string>> = {
  "common.retry": "ลองอีกครั้ง",
  "common.restart": "รีสตาร์ทแอป",
  "common.copyDiagnostics": "คัดลอกข้อมูลวินิจฉัย",
  "common.cancel": "ยกเลิก",

  "step1.eyebrow": "ขั้นตอนที่ 1 จาก 4",
  "step1.title": "เพิ่มบทบรรยายของคุณ",
  "step1.subtitle":
    "ลากไฟล์บรรยายตัฟซีรแบบยาวมาวางที่นี่ เราจะถอดเสียงภาษาไทย–อาหรับและค้นหาช่วงที่น่าสนใจให้คุณ",
  "step1.clip.title": "เพิ่มคลิปของคุณ",
  "step1.clip.subtitle":
    "วางคลิปที่ตัดมาแล้ว เราจะถอดเสียงภาษาไทย–อาหรับและพาคุณไปทำซับไตเติลทันที",

  "step1.mode.lecture.title": "ตัดคลิปและทำซับ",
  "step1.mode.lecture.description": "ไฟล์บรรยายยาว — เลือกช่วงคลิป แล้วค่อยทำซับไตเติล",
  "step1.mode.subtitleOnly.title": "ทำซับอย่างเดียว",
  "step1.mode.subtitleOnly.description":
    "คลิปที่ตัดมาแล้ว — ถอดเสียงและไปทำซับไตเติลทันที",

  "step1.drop.dragging": "ปล่อยเพื่อโหลดไฟล์บรรยาย",
  "step1.drop.selected": "เลือกไฟล์บรรยายแล้ว",
  "step1.drop.transcriptReady": "ข้อความถอดเสียงพร้อมแล้ว",
  "step1.drop.default": "วางไฟล์บรรยายที่นี่",
  "step1.drop.hintDragging": "MP4, MOV หรือ MKV",
  "step1.drop.hintSelected": "พร้อมถอดเสียงในเครื่องนี้ วางไฟล์อื่นเพื่อแทนที่",
  "step1.drop.hintTranscript":
    "ข้อความถอดเสียงถูกบันทึกในโปรเจกต์นี้แล้ว ไปค้นหาคลิปต่อ หรือแทนที่ไฟล์บรรยาย",
  "step1.drop.hintDefault":
    "MP4, MOV หรือ MKV รองรับไฟล์บรรยายตัฟซีรแบบยาว เสียงอยู่ในเครื่องนี้เท่านั้น",
  "step1.clip.drop.dragging": "ปล่อยเพื่อโหลดคลิป",
  "step1.clip.drop.selected": "เลือกคลิปแล้ว",
  "step1.clip.drop.transcriptReady": "คลิปพร้อมทำซับแล้ว",
  "step1.clip.drop.default": "วางคลิปของคุณที่นี่",
  "step1.clip.drop.hintDragging": "MP4, MOV หรือ MKV",
  "step1.clip.drop.hintSelected": "พร้อมถอดเสียงแล้ว วางไฟล์อื่นเพื่อแทนที่",
  "step1.clip.drop.hintTranscript":
    "ข้อความถอดเสียงถูกบันทึกในโปรเจกต์นี้แล้ว ไปทำซับไตเติลต่อ หรือแทนที่คลิป",
  "step1.clip.drop.hintDefault":
    "MP4, MOV หรือ MKV สำหรับคลิปที่ตัดมาแล้ว เสียงอยู่ในเครื่องนี้เท่านั้น",
  "step1.browse": "เลือกไฟล์",
  "step1.change": "เปลี่ยน",

  "step1.transcript.title": "ข้อความถอดเสียงพร้อมแล้ว",
  "step1.transcript.continue": "ไปค้นหาคลิปต่อ",
  "step1.transcript.replace": "แทนที่ไฟล์บรรยาย",
  "step1.clip.transcript.continue": "ไปทำซับไตเติลต่อ",
  "step1.clip.transcript.replace": "แทนที่คลิป",
  "step1.transcript.exportAi": "ส่งออกเพื่อแชท AI",
  "step1.transcript.exportAiHint":
    "ให้แชท AI ตัวใดก็ได้ช่วยเลือกคลิป แล้วนำผลลัพธ์กลับมาวางในขั้นที่ 2",
  "step1.transcript.exportAiSaved": "บันทึกไฟล์บทค้นหาแล้ว",

  "step1.busy.title": "กำลังแยกเสียงและถอดเสียง…",
  "step1.busy.description":
    "การถอดเสียงทำในเบื้องหลัง บรรยายยาวอาจใช้เวลาหลายนาที — แอปยังใช้งานได้ตามปกติ",

  "step1.transcribe.title": "ถอดเสียงบรรยาย",
  "step1.transcribe.description":
    "เราจะแยกเสียงและถอดเสียงภาษาไทย–อาหรับ จากนั้นนำอภิธานศัพท์ไปใช้กับข้อความ",
  "step1.transcribe.cta": "ถอดเสียงและค้นหาคลิป",
  "step1.transcribe.chooseFirst": "เลือกไฟล์บรรยายก่อน",
  "step1.clip.transcribe.title": "ถอดเสียงคลิป",
  "step1.clip.transcribe.cta": "ถอดเสียงและไปทำซับ",
  "step1.clip.transcribe.chooseFirst": "เลือกไฟล์คลิปก่อน",
  "step1.transcribe.downloadNote":
    "การถอดเสียงครั้งแรกในเครื่องนี้จะดาวน์โหลดไฟล์ AI ประมาณ 1.5 GB",

  "step1.brief.title": "พรอมป์หลัก (สำหรับค้นหาคลิป)",
  "step1.brief.description": "คำสั่งหลักที่ AI ใช้เลือกคลิป โดย AI เป็นผู้กำหนดจำนวนคลิปและความยาวของแต่ละคลิป บันทึกเป็นพรีเซ็ตแล้วสลับใช้ได้ตามต้องการ",
  "step1.brief.edit": "แก้พรอมป์หลัก",

  "step1.guide.title": "พรอมป์เพิ่มเติม (ไม่บังคับ)",
  "step1.guide.description": "คำสั่งเฉพาะสำหรับไฟล์บรรยายที่เปิดอยู่นี้เท่านั้น — เว้นว่างไว้ได้",
  "step1.guide.placeholder":
    "เน้นเรื่องราวของบรรดานบีและข้อปฏิบัติ ละเว้น 10 นาทีแรกที่เป็นการทดสอบเสียง",

  "step1.ai.title": "ตั้งค่า AI",
  "step1.ai.description": "เลือกเองว่าขั้นตอนใดทำงานที่ไหน",
  "step1.ai.change": "เปลี่ยนการตั้งค่า AI",
  "step1.ai.downloadNote":
    "การถอดเสียงครั้งแรกในเครื่องนี้จะดาวน์โหลดไฟล์ AI ประมาณ 1.5 GB",

  "step1.offline.title": "โปรแกรมประมวลผลไม่เริ่มทำงาน",
  "step1.offline.description":
    "การถอดเสียงต้องใช้โปรแกรมประมวลผล ลองอีกครั้ง หรือรีสตาร์ทแอปหากยังไม่หาย",

  "step1.privacy":
    "เสียง ข้อความถอดเสียง และคลิปจะอยู่ในเครื่องนี้ เว้นแต่เลือกโหมดคลาวด์",

  // Step 2 · Import from chat
  "step2.import.title": "นำเข้าคลิปจากแชท AI",
  "step2.import.description":
    "วางคำตอบ JSON จากแชท AI คลิปจะเข้ามาในฐานะข้อเสนอ — ตรวจแต่ละคลิปก่อนอนุมัติ",
  "step2.import.placeholder":
    '{"clips": [{"start": 83.5, "end": 141.2, "title": "…", "rationale": "…"}]}',
  "step2.import.summary": "แสดง {kept}/{total} คลิป",
  "step2.import.dropped": "ตัดออก {count} รายการ",
  "step2.import.thinned":
    "คลิปเยอะเกินไปสำหรับบรรยายชุดนี้ — เก็บตัวอย่างกระจาย {kept} คลิป",
  "step2.import.overlap": "ทับซ้อนกับคลิปที่อนุมัติแล้ว",
  "step2.import.clamped": "ปรับเวลาให้อยู่ในช่วงของบรรยาย",
  "step2.import.import": "นำเข้าคลิป · {count}",
  "step2.import.noClips": "ไม่พบคลิปที่ใช้ได้ในข้อความนี้",
  "step2.import.added": "เพิ่มคลิปแล้ว: {count}",
  "step2.import.failed": "นำเข้าคลิปไม่สำเร็จ",

  "settings.language": "ภาษา",
  "settings.language.hint": "ภาษาของหน้าจอ",
};

/** Translate a key with optional `{name}` interpolation. */
export function translate(
  locale: Locale,
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  const template = (locale === "th" ? TH[key] : undefined) ?? EN[key];
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    name in vars ? String(vars[name]) : `{${name}}`,
  );
}

/** Locale-aware translator bound to the persisted UI language. */
export function useI18n() {
  const locale = useSettingsStore((state) => state.uiLanguage);
  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) =>
      translate(locale, key, vars),
    [locale],
  );
  return { locale, t };
}

/**
 * Selective translation for copy outside Step 1.
 *
 * Keyed by the English source string so a string can be added to the Thai side
 * incrementally: anything without a reviewed entry stays English. Deliberately
 * absent are format tokens, keyboard shortcuts, model/provider names, file
 * extensions and product names — translating those would confuse an editor.
 * `App` subscribes to `uiLanguage`, so every screen re-renders on a change.
 */
const TH_BY_EN: Record<string, string> = {
  // Common chrome
  Back: "ย้อนกลับ",
  Cancel: "ยกเลิก",
  Save: "บันทึก",
  Delete: "ลบ",
  Edit: "แก้ไข",
  Close: "ปิด",
  Minimize: "ย่อ",
  Maximize: "ขยายใหญ่สุด",
  "Restore down": "คืนขนาดเดิม",
  Retry: "ลองอีกครั้ง",
  Preview: "ดูตัวอย่าง",
  Settings: "การตั้งค่า",
  Approved: "อนุมัติแล้ว",
  Approve: "อนุมัติ",
  Model: "โมเดล",
  Modified: "ปรับเปลี่ยนแล้ว",
  Language: "ภาษา",
  English: "อังกฤษ",
  Play: "เล่น",
  Pause: "หยุดชั่วคราว",
  All: "ทั้งหมด",
  Review: "ตรวจสอบ",

  // Step 2 · Find Clips
  "Step 2 of 4 · Review & find more": "ขั้นตอนที่ 2 จาก 4 · ตรวจสอบและค้นหาเพิ่ม",
  "Find clips": "ค้นหาคลิป",
  "Proposed clips": "คลิปที่เสนอ",
  "No clips proposed yet": "ยังไม่มีคลิปที่เสนอ",
  "Change lecture": "เปลี่ยนไฟล์บรรยาย",
  "Re-link": "เชื่อมต่อใหม่",
  "Re-link lecture": "เชื่อมต่อไฟล์ใหม่",
  "Lecture can't be opened at its saved location.":
    "ไม่สามารถเปิดไฟล์บรรยายจากตำแหน่งที่บันทึกไว้ได้",
  "The lecture can't be opened at its saved location. It may be on a disconnected drive.":
    "ไม่สามารถเปิดไฟล์บรรยายจากตำแหน่งที่บันทึกไว้ได้ อาจอยู่บนไดรฟ์ที่ถอดออก",
  "The lecture can't be read at its saved location.":
    "ไม่สามารถอ่านไฟล์บรรยายจากตำแหน่งที่บันทึกไว้ได้",
  "This format can't be previewed in-app. Trimming and export still work.":
    "รูปแบบนี้แสดงตัวอย่างในแอปไม่ได้ แต่ยังตัดคลิปและส่งออกได้",
  "The preview stream was interrupted. Try again.": "สตรีมตัวอย่างถูกขัดจังหวะ ลองอีกครั้ง",
  "The preview could not load this file.": "ไม่สามารถโหลดตัวอย่างของไฟล์นี้",
  "Unsupported file": "ไฟล์ไม่รองรับ",
  "Choose an MP4, MOV or MKV lecture.": "เลือกไฟล์บรรยาย MP4, MOV หรือ MKV",
  "Re-link needs the desktop app": "การเชื่อมต่อใหม่ต้องใช้แอปเดสก์ท็อป",
  "Can't read that file": "ไม่สามารถอ่านไฟล์นั้น",
  "The selected file could not be opened.": "ไม่สามารถเปิดไฟล์ที่เลือกได้",
  "Different lecture length": "ความยาวไฟล์บรรยายต่างกัน",
  "This file's length differs from the original. Clips and subtitles may not line up.":
    "ความยาวไฟล์นี้ต่างจากต้นฉบับ คลิปและคำบรรยายอาจไม่ตรงกัน",
  "Lecture re-linked": "เชื่อมต่อไฟล์บรรยายใหม่แล้ว",
  "Clip finding failed": "การค้นหาคลิปล้มเหลว",
  "Re-transcribe": "ถอดเสียงใหม่",
  "Looking for more moments…": "กำลังค้นหาช่วงอื่นเพิ่มเติม…",
  "Reading the transcript for self-contained moments…":
    "กำลังอ่านข้อความถอดเสียงเพื่อหาช่วงที่สมบูรณ์…",
  "Search setup": "การตั้งค่าการค้นหา",
  "Set up, then Start": "ตั้งค่าแล้วเริ่มค้นหา",
  "Shortest (s)": "สั้นสุด (วินาที)",
  "Longest (s)": "ยาวสุด (วินาที)",
  "Re-find mode": "โหมดค้นหาใหม่",
  "Find more": "ค้นหาเพิ่ม",
  "Start over": "เริ่มใหม่",
  "Additional instructions for this search": "คำแนะนำเพิ่มเติมสำหรับการค้นหาครั้งนี้",
  "Start over with new clips": "เริ่มใหม่ด้วยคลิปใหม่",
  "Search again (keeps approved)": "ค้นหาอีกครั้ง (เก็บคลิปที่อนุมัติไว้)",
  "Replace unapproved clips?": "แทนที่คลิปที่ยังไม่อนุมัติ?",
  "Search and replace": "ค้นหาและแทนที่",
  "Approve clips to keep them out of the next search.":
    "อนุมัติคลิปเพื่อไม่ให้รวมอยู่ในการค้นหาครั้งต่อไป",
  "No clip selected": "ยังไม่ได้เลือกคลิป",
  "Select a clip to preview": "เลือกคลิปเพื่อดูตัวอย่าง",
  "No video preview available": "ไม่มีตัวอย่างวิดีโอ",
  "Edge step size": "ขนาดขั้นการปรับขอบ",
  "Auto-pad cut buffer": "กันชนการตัดอัตโนมัติ",
  "Select a clip to preview and trim it.": "เลือกคลิปเพื่อดูตัวอย่างและปรับขอบ",
  "Continue to subtitles": "ไปยังซับไตเติล",
  "Back to upload": "กลับไปเพิ่มไฟล์",
  "No project open": "ไม่มีโปรเจกต์ที่เปิดอยู่",
  "Go to Step 1": "ไปขั้นตอนที่ 1",
  "Transcript missing": "ไม่มีข้อความถอดเสียง",
  "Clip removed": "ลบคลิปแล้ว",
  "Discovery cancelled": "ยกเลิกการค้นหาแล้ว",
  "No new clips": "ไม่มีคลิปใหม่",
  "Finding clips": "กำลังค้นหาคลิป",
  "Starting over with new clips": "กำลังเริ่มใหม่ด้วยคลิปใหม่",
  "Search complete": "ค้นหาเสร็จแล้ว",
  "Clip proposals ready": "คลิปที่เสนอพร้อมแล้ว",

  // Step 3 · Subtitles
  "Step 3 of 4": "ขั้นตอนที่ 3 จาก 4",
  Subtitles: "ซับไตเติล",
  "Subtitle lines": "บรรทัดซับไตเติล",
  "To check": "รอตรวจ",
  "Add line": "เพิ่มบรรทัด",
  "Check Arabic": "ตรวจภาษาอาหรับ",
  "No Arabic lines": "ไม่มีบรรทัดภาษาอาหรับ",
  "No Thai line": "ไม่มีบรรทัดภาษาไทย",
  "No Arabic line": "ไม่มีบรรทัดภาษาอาหรับ",
  "No subtitle lines for this clip": "ไม่มีบรรทัดซับไตเติลสำหรับคลิปนี้",
  "Every line in this clip is checked": "ตรวจครบทุกบรรทัดในคลิปนี้แล้ว",
  "Switch to All to edit a line again.": "เปลี่ยนไปที่ “ทั้งหมด” เพื่อแก้ไขบรรทัดอีกครั้ง",
  "Rebuild lines": "สร้างบรรทัดใหม่",
  "Rebuild lines from transcript": "สร้างบรรทัดใหม่จากข้อความถอดเสียง",
  "Continue to export": "ไปยังการส่งออก",
  "Back to clip discovery": "กลับไปค้นหาคลิป",
  "Custom style": "สไตล์ที่กำหนดเอง",
  "Safe zone": "พื้นที่ปลอดภัย",
  "Previous line": "บรรทัดก่อนหน้า",
  "Next line": "บรรทัดถัดไป",
  Mute: "ปิดเสียง",
  Unmute: "เปิดเสียง",
  "Output preview": "ตัวอย่างผลลัพธ์",
  "Aspect ratio": "อัตราส่วนภาพ",
  "Framing mode": "โหมดจัดเฟรม",
  "Blur fill": "เติมแบบเบลอ",
  "Center crop": "ครอปกลาง",
  "No approved clips": "ไม่มีคลิปที่อนุมัติแล้ว",
  "Original Thai line restored": "คืนบรรทัดภาษาไทยเดิมแล้ว",
  "Arabic corrected": "แก้ภาษาอาหรับแล้ว",
  "Arabic checked": "ตรวจภาษาอาหรับแล้ว",
  "Arabic passages": "ข้อความภาษาอาหรับ",
  "No Arabic passages in this clip.": "ไม่มีข้อความภาษาอาหรับในคลิปนี้",
  "Restore Thai": "คืนภาษาไทย",
  Undo: "เลิกทำ",
  Redo: "ทำซ้ำ",
  "Reset subtitles": "รีเซ็ตซับไตเติล",
  "Reset subtitles to default": "รีเซ็ตซับไตเติลเป็นค่าเริ่มต้น",
  "Reset subtitles to default?": "รีเซ็ตซับไตเติลเป็นค่าเริ่มต้น?",
  "Subtitles reset to default": "รีเซ็ตซับไตเติลเป็นค่าเริ่มต้นแล้ว",
  "Play continuously": "เล่นต่อเนื่อง",
  "Continuous playback on — plays without stopping at subtitle block ends":
    "เล่นต่อเนื่องเปิดอยู่ — เล่นโดยไม่หยุดที่ท้ายบล็อกซับไตเติล",
  "Play continuously without stopping at the selected subtitle block's end":
    "เล่นต่อเนื่องโดยไม่หยุดที่ท้ายบล็อกซับไตเติลที่เลือก",
  "Undo / redo subtitle edits": "เลิกทำ / ทำซ้ำการแก้ไขซับไตเติล",
  "Step 3 · Subtitle lines & track": "ขั้นตอนที่ 3 · บรรทัดและแทร็กซับไตเติล",
  "Resize subtitle editor and preview": "ปรับขนาดช่องแก้ไขซับไตเติลและพรีวิว",
  "Drag to resize · Double-click to reset": "ลากเพื่อปรับขนาด · ดับเบิลคลิกเพื่อรีเซ็ต",
  "Split at playhead": "ตัดที่ตำแหน่งเล่น",
  "Set start to playhead": "ตั้งจุดเริ่มที่ตำแหน่งเล่น",
  "Set end to playhead": "ตั้งจุดจบที่ตำแหน่งเล่น",
  "Add media": "เพิ่มสื่อแทรก",
  Media: "สื่อแทรก",
  "Edit selected insert": "แก้ไขสื่อแทรกที่เลือก",
  "Replace": "เปลี่ยนไฟล์",
  "Match subtitle": "ให้ตรงกับซับไตเติล",
  "Reset full frame": "รีเซ็ตเต็มเฟรม",
  "Resize preview and timeline": "ปรับขนาดพรีวิวและไทม์ไลน์",
  "Collapse sessions": "ซ่อนแถบเซสชัน",
  "Show sessions": "แสดงแถบเซสชัน",
  System: "ระบบ",
  "Available fonts": "ฟอนต์ที่ใช้งานได้",

  // Step 4 · Export
  Export: "ส่งออก",
  "Export queue": "คิวส่งออก",
  "Nothing to export yet": "ยังไม่มีอะไรให้ส่งออก",
  "Step 4 of 4 · Batch render": "ขั้นตอนที่ 4 จาก 4 · เรนเดอร์เป็นชุด",
  "Rendering your clips…": "กำลังเรนเดอร์คลิปของคุณ…",
  "Cancel render": "ยกเลิกการเรนเดอร์",
  "Open folder": "เปิดโฟลเดอร์",
  "Copy path": "คัดลอกพาธ",
  "Back to subtitles": "กลับไปซับไตเติล",
  "Render again": "เรนเดอร์อีกครั้ง",
  "Filename template": "แม่แบบชื่อไฟล์",
  "Output folder": "โฟลเดอร์ผลลัพธ์",
  "Choose a folder": "เลือกโฟลเดอร์",
  "Browse…": "เรียกดู…",
  "Also export .SRT": "ส่งออก .SRT ด้วย",
  "Also export .SRT file": "ส่งออกไฟล์ .SRT ด้วย",
  "Hardware encoding (GPU)": "การเข้ารหัสแบบฮาร์ดแวร์ (GPU)",
  "Burned-in subtitle styles": "สไตล์ซับไตเติลที่ฝังในวิดีโอ",
  "Resulting names": "ชื่อไฟล์ที่ได้",
  "Windows-safe": "ปลอดภัยสำหรับ Windows",
  "GPU ready": "GPU พร้อม",
  "CPU fallback (slower)": "สำรอง CPU (ช้ากว่า)",
  Rendered: "เรนเดอร์แล้ว",
  Failed: "ล้มเหลว",
  Rendering: "กำลังเรนเดอร์",
  Cancelled: "ยกเลิกแล้ว",
  Queued: "อยู่ในคิว",
  "9:16 Vertical": "แนวตั้ง 9:16",
  "16:9 Widescreen": "จอกว้าง 16:9",

  // Configuration screens
  "Speech-to-text": "ถอดเสียง",
  "AI model": "โมเดล AI",
  "Cut buffer padding": "กันชนการตัด",
  "Style presets": "พรีเซ็ตสไตล์",
  "Custom fonts": "ฟอนต์ที่เพิ่มเอง",
  "Fonts": "ฟอนต์",
  "Arabic verification": "การตรวจภาษาอาหรับ",
  "Add preset": "เพิ่มพรีเซ็ต",
  "New preset": "พรีเซ็ตใหม่",
  "New style preset": "พรีเซ็ตสไตล์ใหม่",
  "Edit style preset": "แก้ไขพรีเซ็ตสไตล์",
  "Preset name": "ชื่อพรีเซ็ต",
  "Save preset": "บันทึกพรีเซ็ต",
  "Save changes": "บันทึกการเปลี่ยนแปลง",
  "Delete preset?": "ลบพรีเซ็ต?",
  Controls: "การควบคุม",
  Typography: "การจัดหนังสือ",
  "Line breaking": "การตัดบรรทัด",
  "Font family": "ตระกูลฟอนต์",
  "Font size": "ขนาดฟอนต์",
  "Outline width": "ความกว้างขอบ",
  "Box opacity": "ความโปร่งใสของกล่อง",
  Bold: "ตัวหนา",
  Color: "สี",
  "Outline color": "สีขอบ",
  "Play clip": "เล่นคลิป",
  Presets: "พรีเซ็ต",
  "Show clip": "แสดงคลิป",
  Arabic: "อาหรับ",
  Thai: "ไทย",
  "Max characters per line": "จำนวนตัวอักษรสูงสุดต่อบรรทัด",
  "Lines per subtitle": "จำนวนบรรทัดต่อซับไตเติล",
  Two: "สอง",
  One: "หนึ่ง",
  "Verification model": "โมเดลตรวจสอบ",
  Inherit: "สืบทอด",
  "Import .TTF / .OTF": "นำเข้า .TTF / .OTF",
  "Export defaults": "ค่าเริ่มต้นการส่งออก",
  "Target resolution": "ความละเอียดเป้าหมาย",
  "Style preset updated": "อัปเดตพรีเซ็ตสไตล์แล้ว",
  "Style preset saved": "บันทึกพรีเซ็ตสไตล์แล้ว",
  "Preset deleted": "ลบพรีเซ็ตแล้ว",
  "Custom font imported": "นำเข้าฟอนต์ที่เพิ่มเองแล้ว",
  "Font import failed": "นำเข้าฟอนต์ล้มเหลว",
  "e.g. Lecture gold": "เช่น สีทองสำหรับบทบรรยาย",
  "Edits apply live while you tune the style.": "การแก้ไขมีผลทันทีขณะปรับสไตล์",

  // Settings
  "AI connection": "การเชื่อมต่อ AI",
  "Fast judgments": "การตัดสินใจเร็ว",
  "GPU acceleration": "การเร่งด้วย GPU",
  "Storage & cache": "พื้นที่จัดเก็บและแคช",
  "Engine & diagnostics": "เครื่องมือประมวลผลและข้อมูลวินิจฉัย",
  "Backup & reset": "สำรองและรีเซ็ต",
  Updates: "การอัปเดต",
  "Keyboard shortcuts": "ทางลัดแป้นพิมพ์",
  "Back to app": "กลับไปแอป",
  Connected: "เชื่อมต่อแล้ว",
  "Test connection": "ทดสอบการเชื่อมต่อ",
  "Check again": "ตรวจอีกครั้ง",
  "Display language": "ภาษาที่แสดง",
  "Reset defaults": "รีเซ็ตค่าเริ่มต้น",
  "Reset all settings?": "รีเซ็ตการตั้งค่าทั้งหมด?",
  Reset: "รีเซ็ต",
  "Settings imported": "นำเข้าการตั้งค่าแล้ว",
  "Settings exported": "ส่งออกการตั้งค่าแล้ว",
  "Import failed": "นำเข้าล้มเหลว",
  "Diagnostics copied": "คัดลอกข้อมูลวินิจฉัยแล้ว",
  "Copy diagnostics": "คัดลอกข้อมูลวินิจฉัย",
  "App version": "เวอร์ชันแอป",
  "Engine version": "เวอร์ชันเครื่องมือประมวลผล",
  Acceleration: "การเร่งความเร็ว",
  Transcription: "การถอดเสียง",
  Encoding: "การเข้ารหัส",
  "GPU memory": "หน่วยความจำ GPU",
  Available: "พร้อมใช้งาน",
  Missing: "ไม่พบ",
  "Check for updates": "ตรวจหาการอัปเดต",
  "View all releases": "ดูการเปิดตัวทั้งหมด",
  "Install & restart": "ติดตั้งและรีสตาร์ท",
  "All shortcuts": "ทางลัดทั้งหมด",
  "Used in:": "ใช้ใน:",
  "Step 2 preview · Step 3 Output preview":
    "พรีวิวขั้นตอนที่ 2 · พรีวิวผลลัพธ์ขั้นตอนที่ 3",
  "Step 2 · waveform & trim": "ขั้นตอนที่ 2 · คลื่นเสียงและตัดต่อ",
  "Step 3 · Subtitle lines & Output preview":
    "ขั้นตอนที่ 3 · บรรทัดซับไตเติลและพรีวิวผลลัพธ์",
  "Step 3 · Subtitle lines": "ขั้นตอนที่ 3 · บรรทัดซับไตเติล",
  "Step 3 · Output preview (focus mode)":
    "ขั้นตอนที่ 3 · พรีวิวผลลัพธ์ (โหมดโฟกัส)",
  "Step 3 · Subtitle lines editor": "ขั้นตอนที่ 3 · ตัวแก้ไขบรรทัดซับไตเติล",
  "Any step · Command palette": "ทุกขั้นตอน · คำสั่งด่วน",
  "Download link copied": "คัดลอกลิงก์ดาวน์โหลดแล้ว",

  // Sessions & shell
  Today: "วันนี้",
  Yesterday: "เมื่อวาน",
  Earlier: "ก่อนหน้านี้",
  Sessions: "เซสชัน",
  "New session": "เซสชันใหม่",
  "Open .tafseer": "เปิด .tafseer",
  "Session name": "ชื่อเซสชัน",
  "Session removed": "ลบเซสชันแล้ว",
  "Remove this session?": "ลบเซสชันนี้?",
  "Keep session": "เก็บเซสชันไว้",
  "Remove session": "ลบเซสชัน",
  "Auto-save is on": "เปิดการบันทึกอัตโนมัติ",
  "Auto-save failed — changes are at risk": "บันทึกอัตโนมัติล้มเหลว — การเปลี่ยนแปลงอาจสูญหาย",
  "Rename (or double-click the row)": "เปลี่ยนชื่อ (หรือดับเบิลคลิกแถว)",
  "You're not in a session": "คุณยังไม่ได้อยู่ในเซสชัน",
  "Create new session": "สร้างเซสชันใหม่",
  "Open a session": "เปิดเซสชัน",
  "Open a .tafseer file…": "เปิดไฟล์ .tafseer…",
  "Wizard steps": "ขั้นตอนการทำงาน",
  "Recent AI activity": "กิจกรรม AI ล่าสุด",
  "No AI runs yet this session.": "ยังไม่มีการทำงานของ AI ในเซสชันนี้",
  "Open settings": "เปิดการตั้งค่า",
  "Engine ready": "เครื่องมือประมวลผลพร้อม",
  "Checking…": "กำลังตรวจ…",
  "Engine not responding": "เครื่องมือประมวลผลไม่ตอบสนอง",
  "Not checked yet": "ยังไม่ได้ตรวจ",
  "GPU memory:": "หน่วยความจำ GPU:",
  "Click to check the processing engine again.": "คลิกเพื่อตรวจเครื่องมือประมวลผลอีกครั้ง",
  "Running tasks": "งานที่กำลังทำงาน",
  "Rendering clips": "กำลังเรนเดอร์คลิป",
  "These keep running when you change steps or sessions.": "งานเหล่านี้ยังทำงานต่อเมื่อเปลี่ยนขั้นตอนหรือเซสชัน",
  "Stop tasks & quit": "หยุดงานและออก",
  "Keep running in tray": "ปล่อยให้ทำงานต่อในถาด",

  // Prompt drawer
  "Using the built-in defaults": "ใช้ค่าที่มีอยู่แล้ว",
  "Initial prompt updated": "อัปเดตพรอมป์หลักแล้ว",
  "Name the preset first": "ตั้งชื่อพรีเซ็ตก่อน",
  "The prompt is empty": "พรอมป์ยังว่างอยู่",
  "Prompt preset saved": "บันทึกพรีเซ็ตพรอมป์แล้ว",
  "Draft cleared": "ล้างร่างแล้ว",
  "Preset text restored": "คืนข้อความพรีเซ็ตแล้ว",
  "Initial prompt — clip finding": "พรอมป์หลัก — การค้นหาคลิป",
  "Close initial prompt": "ปิดพรอมป์หลัก",
  "Custom / default": "กำหนดเอง / ค่าเริ่มต้น",
  "What to look for": "สิ่งที่ต้องการค้นหา",
  "Reset to preset": "รีเซ็ตเป็นพรีเซ็ต",
  "Clear draft": "ล้างร่าง",
  "Save as a preset": "บันทึกเป็นพรีเซ็ต",
  "Save prompt": "บันทึกพรอมป์",
  "Leave empty to use the built-in defaults.": "เว้นว่างไว้เพื่อใช้ค่าที่มีอยู่แล้ว",
  "Loaded from a saved preset.": "โหลดจากพรีเซ็ตที่บันทึกไว้",
  "Saved presets": "พรีเซ็ตที่บันทึกไว้",
  "No saved presets yet — save one above.": "ยังไม่มีพรีเซ็ตที่บันทึกไว้ — บันทึกอันใหม่ด้านบน",
  Applied: "ใช้อยู่",
  "Delete preset": "ลบพรีเซ็ต",
  "Delete this preset?": "ลบพรีเซ็ตนี้หรือไม่",
  "The saved prompt is removed from the list. This project's current prompt stays as it is.":
    "พรอมป์ที่บันทึกไว้จะถูกลบออกจากรายการ พรอมป์ปัจจุบันของโปรเจกต์นี้จะไม่เปลี่ยน",
  "Presets travel with the portable settings backup and can be picked again from this list.":
    "พรีเซ็ตจะติดไปกับการสำรองการตั้งค่าแบบพกพา และเลือกใช้ซ้ำได้จากรายการนี้",
  "Picking a preset loads it into the editor above; Save prompt applies it to this project.":
    "เลือกพรีเซ็ตเพื่อโหลดลงในช่องด้านบน แล้วกดบันทึกพรอมป์เพื่อใช้กับโปรเจกต์นี้",

  // GPU pack
  "Could not enable GPU acceleration": "เปิดการเร่งด้วย GPU ไม่ได้",
  "GPU acceleration installed": "ติดตั้งการเร่งด้วย GPU แล้ว",
  "Restart the app to switch transcription to the GPU.":
    "รีสตาร์ทแอปเพื่อให้การถอดเสียงใช้ GPU",
  "Could not restart": "รีสตาร์ทไม่ได้",
  "Restart to use the GPU": "รีสตาร์ทเพื่อใช้ GPU",
  "Until then everything keeps running on the CPU.": "จนกว่าจะรีสตาร์ท ทุกอย่างยังทำงานบน CPU",
  "Enable GPU acceleration": "เปิดการเร่งด้วย GPU",
  "One download, no driver setup. CPU works meanwhile.": "ดาวน์โหลดครั้งเดียว ไม่ต้องตั้งค่าไดรเวอร์ ระหว่างนี้ CPU ยังใช้งานได้",
  "GPU acceleration enabled": "เปิดการเร่งด้วย GPU แล้ว",
  "Available in the installed desktop app": "ใช้ได้ในแอปเดสก์ท็อปที่ติดตั้งแล้ว",
  "CPU fallback automatic": "สำรอง CPU อัตโนมัติ",

  // App update toast
  "Open Settings → Updates to install it. Nothing installs automatically.":
    "เปิด การตั้งค่า → การอัปเดตเพื่อติดตั้ง ไม่มีการติดตั้งอัตโนมัติ",
  "View updates": "ดูการอัปเดต",

  // Stage configuration descriptions
  "Speech-to-text engine and model. Changes save automatically.":
    "เครื่องมือถอดเสียงและโมเดล การเปลี่ยนแปลงบันทึกอัตโนมัติ",
  "Clip finding engine, model and cut buffer. Changes save automatically.":
    "เครื่องมือค้นหาคลิป โมเดล และกันชนการตัด บันทึกอัตโนมัติ",
  "Fonts, Arabic and Thai typography, style presets, and Arabic verification. Changes save automatically.":
    "ฟอนต์ การจัดหนังสืออาหรับและไทย พรีเซ็ตสไตล์ และการตรวจภาษาอาหรับ บันทึกอัตโนมัติ",
  "File names, subtitles and export defaults. Changes save automatically.":
    "ชื่อไฟล์ ซับไตเติล และค่าเริ่มต้นการส่งออก บันทึกอัตโนมัติ",
  "One-click themes applied to the preview and the exported subtitles. Open the live style editor to create a new preset or edit an existing one.":
    "ธีมที่ใช้ได้ด้วยคลิกเดียวทั้งในตัวอย่างและซับไตเติลที่ส่งออก เปิดตัวแก้สไตล์เพื่อสร้างหรือแก้พรีเซ็ต",
  "Fonts are added to the app so exported subtitles always render Thai and Uthmani Arabic correctly.":
    "เพิ่มฟอนต์เพื่อให้ซับไตเติลที่ส่งออกแสดงภาษาไทยและอาหรับอุษมานีได้ถูกต้องเสมอ",
  "Checks the Uthmani Quranic/Hadith spelling of each Arabic line in Step 3. Used for Arabic spelling checks only and defaults to the Find Clips model.":
    "ตรวจการสะกดตามอุษมานีของข้อความอัลกุรอานและหะดีษในขั้นตอนที่ 3 ใช้เฉพาะการตรวจภาษาอาหรับ และใช้โมเดลเดียวกับการค้นหาคลิปตามค่าเริ่มต้น",
  "No custom fonts imported yet — system fonts are used until you import.":
    "ยังไม่มีฟอนต์ที่เพิ่มเอง ระบบจะใช้ฟอนต์ของเครื่องจนกว่าจะนำเข้า",
  "No fonts imported yet — system fonts are used until you import.":
    "ยังไม่มีฟอนต์ที่เพิ่มเอง ระบบจะใช้ฟอนต์ของเครื่องจนกว่าจะนำเข้า",
  "Uses the same engine and model chosen for clip finding. Change them in the Find Clips configuration.":
    "ใช้เครื่องมือและโมเดลเดียวกับการค้นหาคลิป เปลี่ยนได้ในการตั้งค่าค้นหาคลิป",
  "A sample line drawn on the export frame with the current typography. The frame never plays and never uses the lecture.":
    "บรรทัดตัวอย่างที่วาดบนเฟรมส่งออกด้วยการจัดหนังสือปัจจุบัน เฟรมนี้ไม่เล่นและไม่ใช้ไฟล์บรรยาย",
  "Sample line at export size. Drag a line or use ↑↓ to move it.":
    "บรรทัดตัวอย่างตามขนาดส่งออก ลากบรรทัดหรือใช้ ↑↓ เพื่อเลื่อน",
  "This removes the saved theme. Current typography stays as it is.":
    "จะลบธีมที่บันทึกไว้ การจัดหนังสือปัจจุบันยังคงอยู่",

  // Settings descriptions and field labels
  "One AI connection for clip finding and cloud speech-to-text — cloud or on this computer.":
    "เชื่อมต่อ AI ครั้งเดียวสำหรับค้นหาคลิปและถอดเสียงบนคลาวด์ หรือบนเครื่องนี้",
  "Small, fast models for yes/no and ranking decisions. They make each step quicker and fall back automatically when they are off.":
    "โมเดลขนาดเล็กที่ตัดสินใจเร็วสำหรับคำตอบใช่/ไม่ใช่และการจัดลำดับ ทำให้แต่ละขั้นตอนเร็วขึ้นและสำรองอัตโนมัติเมื่อปิด",
  "Optional hardware acceleration. Everything falls back to the CPU automatically.":
    "การเร่งด้วยฮาร์ดแวร์เป็นตัวเลือก และจะสำรองไปใช้ CPU อัตโนมัติ",
  "Auto-save, the project folder and the temporary disk cache.":
    "การบันทึกอัตโนมัติ โฟลเดอร์โปรเจกต์ และแคชชั่วคราว",
  "Live status of the processing engine, plus a copyable support bundle.":
    "สถานะปัจจุบันของเครื่องมือประมวลผล พร้อมชุดข้อมูล/support ที่คัดลอกได้",
  "Export or import every setting, or reset to defaults.":
    "ส่งออก นำเข้า หรือรีเซ็ตการตั้งค่าทั้งหมด",
  "Signed release updates for the installed desktop app.":
    "การอัปเดตที่เซ็นชื่อสำหรับแอปเดสก์ท็อปที่ติดตั้งแล้ว",
  "Keyboard shortcuts used across the studio.": "ทางลัดแป้นพิมพ์ที่ใช้ทั่วแอป",
  "Cloud (your AI account)": "คลาวด์ (บัญชี AI ของคุณ)",
  "An OpenAI-compatible connection. The server address and API key are entered here and nowhere else.":
    "การเชื่อมต่อที่เข้ากันได้กับ OpenAI กรอกที่อยู่เซิร์ฟเวอร์และคีย์ API ที่นี่เท่านั้น",
  "Server address": "ที่อยู่เซิร์ฟเวอร์",
  "API key": "คีย์ API",
  "Checks the address and key, then lists available models. No tokens used.":
    "ตรวจที่อยู่และคีย์ แล้วแสดงโมเดลที่ใช้ได้ ไม่มีการใช้โทเค็น",
  "Speech-to-text is checked when you transcribe.": "การถอดเสียงจะตรวจเมื่อเริ่มถอดเสียง",
  "Local (this computer, Ollama)": "ในเครื่อง (เครื่องนี้, Ollama)",
  "The offline engine used when a model selector is switched to “This computer”.":
    "เครื่องมือแบบออฟไลน์ที่ใช้เมื่อเลือก “เครื่องนี้” ในตัวเลือกโมเดล",
  "Ollama found": "พบ Ollama",
  "Ollama not found": "ไม่พบ Ollama",
  "Ollama server address": "ที่อยู่เซิร์ฟเวอร์ Ollama",
  "Install Ollama.": "ติดตั้ง Ollama",
  "Step 1 · finds spoken Arabic and where sentences end":
    "ขั้นตอนที่ 1 · หาข้อความอาหรับที่พูดและจุดจบของประโยค",
  "Step 2 · orders candidate moments before titles are written":
    "ขั้นตอนที่ 2 · จัดลำดับช่วงที่เป็นไปได้ก่อนตั้งชื่อ",
  "Step 3 · skips lines that are already correct":
    "ขั้นตอนที่ 3 · ข้ามบรรทัดที่ถูกต้องอยู่แล้ว",
  "Arabic triage": "การคัดกรองภาษาอาหรับ",
  "This computer": "เครื่องนี้",
  "Your AI account": "บัญชี AI ของคุณ",
  "Runs on this computer": "ทำงานบนเครื่องนี้",
  "Runs on your AI account": "ทำงานบนบัญชี AI ของคุณ",
  "Leaving a switch off keeps today's behavior exactly: the step uses its regular model, or its built-in rules.":
    "การปิดสวิตช์จะคงพฤติกรรมเดิมทุกประการ: ขั้นตอนใช้โมเดลปกติหรือกฎที่มีอยู่แล้ว",
  "Acceleration pack": "ชุดเร่งความเร็ว",
  "Auto-save & project folder": "การบันทึกอัตโนมัติและโฟลเดอร์โปรเจกต์",
  "Auto-save writes a .tafseer snapshot after every edit so a lecture can resume at Step 2 or 3.":
    "การบันทึกอัตโนมัติจะเขียนสแนปชอต .tafseer หลังทุกการแก้ไข เพื่อให้กลับมาทำต่อได้ในขั้นตอนที่ 2 หรือ 3",
  "Auto-save interval": "ช่วงเวลาบันทึกอัตโนมัติ",
  "Project folder": "โฟลเดอร์โปรเจกต์",
  "Used by native save dialogs": "ใช้โดยหน้าต่างบันทึกของระบบ",
  "Disk cache": "แคชในดิสก์",
  "Temporary audio extracts and preview files created by the app.":
    "ไฟล์เสียงและตัวอย่างที่แอปสร้างขึ้นชั่วคราว",
  "Cache size": "ขนาดแคช",
  "Work directory": "โฟลเดอร์ทำงาน",
  "Transcription can use the GPU.": "การถอดเสียงสามารถใช้ GPU ได้",
  "Engine & hardware": "เครื่องมือประมวลผลและฮาร์ดแวร์",
  "Read-only snapshot of the running app and engine.": "ภาพสถานะที่อ่านอย่างเดียวของแอปและเครื่องมือประมวลผล",
  "Diagnostics": "ข้อมูลวินิจฉัย",
  "Copy a support bundle with versions, paths and the last engine health snapshot.":
    "คัดลอกชุดข้อมูลสนับสนุนพร้อมเวอร์ชัน พาธ และสถานะล่าสุดของเครื่องมือประมวลผล",
  "Portable settings backup": "สำรองการตั้งค่าแบบพกพา",
  "Export or import API keys, glossaries, prompts and style presets. Font files themselves are not included — only the list of imported faces.":
    "ส่งออกหรือนำเข้าคีย์ API อภิธานศัพท์ พรอมป์ และพรีเซ็ตสไตล์ ไม่รวมไฟล์ฟอนต์ — รวมเฉพาะรายชื่อฟอนต์ที่นำเข้า",
  "Export settings (.json)": "ส่งออกการตั้งค่า (.json)",
  "Import settings (.json)": "นำเข้าการตั้งค่า (.json)",
  "The exported file contains API keys in plain text. Store it somewhere private and never share it.":
    "ไฟล์ที่ส่งออกมีคีย์ API เป็นข้อความธรรมดา เก็บไว้ในที่ส่วนตัวและอย่าแชร์",
  "Restores the default dark studio configuration and clears every API key, imported font reference, glossary pair, style preset and prompt preset. Export a backup first if you need any of them.":
    "คืนค่าการตั้งค่าเริ่มต้นและลบคีย์ API ฟอนต์ที่นำเข้า อภิธานศัพท์ พรีเซ็ตสไตล์ และพรีเซ็ตพรอมป์ทั้งหมด สำรองก่อนหากต้องการใช้ต่อ",
  "Release channel": "ช่องทางการเปิดตัว",
  "Download the latest release for the installed desktop app. Nothing installs automatically.":
    "ดาวน์โหลดเวอร์ชันล่าสุดสำหรับแอปเดสก์ท็อปที่ติดตั้ง ไม่มีการติดตั้งอัตโนมัติ",
  "Shown after an update check": "แสดงหลังตรวจหาการอัปเดต",
  "Desktop app only": "เฉพาะแอปเดสก์ท็อป",
  "Used across the studio.": "ใช้ทั่วทั้งแอป",
  "You are up to date": "คุณใช้เวอร์ชันล่าสุดแล้ว",
  "No update is staged": "ไม่มีการอัปเดตที่รอติดตั้ง",
  "Update failed": "การอัปเดตล้มเหลว",
  "Update installed": "ติดตั้งการอัปเดตแล้ว",
  "Restart failed": "รีสตาร์ทไม่ได้",

  // Landing and sessions
  "A session keeps one lecture's transcript, clips and subtitles together. Open a saved session to pick up where you left off, or create a new one to start with a lecture.":
    "เซสชันเก็บข้อความถอดเสียง คลิป และซับไตเติลของบทบรรยายหนึ่งไว้ด้วยกัน เปิดเซสชันที่บันทึกไว้เพื่อทำต่อ หรือสร้างใหม่เพื่อเริ่มด้วยบทบรรยาย",
  "Start with a fresh lecture. You'll transcribe the audio and find clips in Step 1.":
    "เริ่มด้วยบทบรรยายใหม่ คุณจะถอดเสียงและค้นหาคลิปในขั้นตอนที่ 1",
  "Resume a recent session or open a saved .tafseer file.":
    "กลับไปทำต่อในเซสชันล่าสุด หรือเปิดไฟล์ .tafseer ที่บันทึกไว้",
  "No recent sessions yet. Your sessions appear here automatically as you work.":
    "ยังไม่มีเซสชันล่าสุด เซสชันจะปรากฏที่นี่โดยอัตโนมัติขณะคุณทำงาน",
  "Transcripts and clips stay on this machine. Settings are available from the Ctrl + K menu.":
    "ข้อความถอดเสียงและคลิปอยู่ในเครื่องนี้ การตั้งค่าเปิดได้จากเมนู Ctrl + K",
  "No sessions yet. Choose “Create new session” on the start screen to begin — every lecture is auto-saved here so you can resume without re-transcribing.":
    "ยังไม่มีเซสชัน เลือก “สร้างเซสชันใหม่” ในหน้าเริ่มต้น — ทุกบทบรรยายจะบันทึกอัตโนมัติที่นี่เพื่อให้ทำต่อโดยไม่ต้องถอดเสียงใหม่",

  // Configuration page titles and option labels
  "Upload configuration": "การตั้งค่าการเพิ่มบทบรรยาย",
  "Find Clips configuration": "การตั้งค่าการค้นหาคลิป",
  "Subtitles configuration": "การตั้งค่าซับไตเติล",
  "Export configuration": "การตั้งค่าการส่งออก",
  "AI service": "บริการ AI",
  "AI service (cloud)": "บริการ AI (คลาวด์)",
  "From your AI connection": "จากการเชื่อมต่อ AI ของคุณ",
  "Installed Ollama models": "โมเดล Ollama ที่ติดตั้งไว้",
  "Auto-detect": "ตรวจจับอัตโนมัติ",
  "Thai (with Arabic)": "ไทย (พร้อมอาหรับ)",
  "Display language of the app.": "ภาษาที่แสดงของแอป",
  "Interface text is translated where it reads naturally; technical names and shortcuts stay in English.":
    "แปลข้อความที่อ่านเข้าใจง่ายเป็นภาษาไทย ชื่อทางเทคนิคและทางลัดยังคงเป็นภาษาอังกฤษ",

  // Step 2 · Import from chat (reason strings come from the importer)
  "Import clips from chat": "นำเข้าคลิปจากแชท AI",
  "missing times": "ไม่มีเวลาเริ่ม/จบ",
  "empty range": "ช่วงเวลาว่าง (จบก่อนเริ่ม)",
  "outside the lecture": "อยู่นอกช่วงของบรรยาย",
  "under 15 seconds": "สั้นกว่า 15 วินาที",
  "Untitled clip": "ไม่มีชื่อคลิป",

  // Hardware encoding (Step 4 + Settings) — independent of the GPU pack
  "Your graphics driver is too old for hardware encoding. Update it, then click Check again. Rendering uses the CPU meanwhile.":
    "ไดรเวอร์การ์ดจอเก่าเกินไปสำหรับการเข้ารหัสแบบฮาร์ดแวร์ อัปเดตไดรเวอร์แล้วกด ตรวจอีกครั้ง ระหว่างนี้จะเรนเดอร์ด้วย CPU",
  "This computer can't encode video on the GPU. Rendering uses the CPU (slower).":
    "คอมพิวเตอร์เครื่องนี้เข้ารหัสวิดีโอด้วย GPU ไม่ได้ จะเรนเดอร์ด้วย CPU (ช้ากว่า)",
  "The video encoder is missing. Reinstall the app; rendering can't start until then.":
    "ไม่พบตัวเข้ารหัสวิดีโอ ติดตั้งแอปใหม่ ระหว่างนี้จะเริ่มเรนเดอร์ไม่ได้",
  "Hardware encoding didn't respond in time. Click Check again; rendering uses the CPU meanwhile.":
    "การเข้ารหัสแบบฮาร์ดแวร์ไม่ตอบสนองทันเวลา กด ตรวจอีกครั้ง ระหว่างนี้จะเรนเดอร์ด้วย CPU",
  "Hardware encoding couldn't start. Rendering uses the CPU (slower).":
    "เริ่มการเข้ารหัสแบบฮาร์ดแวร์ไม่ได้ จะเรนเดอร์ด้วย CPU (ช้ากว่า)",
  "Rendering uses the CPU until the engine reports GPU support.":
    "จะเรนเดอร์ด้วย CPU จนกว่าเอนจินจะรายงานว่ารองรับ GPU",
  "No supported GPU was detected. Rendering uses the CPU (slower).":
    "ไม่พบ GPU ที่รองรับ จะเรนเดอร์ด้วย CPU (ช้ากว่า)",
  "Hardware encoding isn't available. Rendering uses the CPU (slower).":
    "ใช้การเข้ารหัสแบบฮาร์ดแวร์ไม่ได้ จะเรนเดอร์ด้วย CPU (ช้ากว่า)",
  "Encoding (export)": "การเข้ารหัส (ส่งออก)",
  "Transcription (upload)": "การถอดเสียง (อัปโหลด)",
  "The GPU pack speeds up transcription only. Hardware encoding needs an up-to-date graphics driver.":
    "แพ็ก GPU ช่วยเร่งเฉพาะการถอดเสียง การเข้ารหัสแบบฮาร์ดแวร์ต้องใช้ไดรเวอร์การ์ดจอเวอร์ชันล่าสุด",

  // Subtitles-only mode
  "Workflow mode": "โหมดการทำงาน",
  "Subtitles only": "ทำซับอย่างเดียว",
  Skipped: "ข้าม",
  "Skipped in Subtitles-only mode — click to switch to the full workflow":
    "ข้ามในโหมดทำซับอย่างเดียว — คลิกเพื่อสลับเป็นโหมดตัดคลิปและทำซับ",
  "Skipped in Subtitles-only mode": "ข้ามขั้นตอนนี้ในโหมดทำซับอย่างเดียว",
  "Subtitles-only mode skips clip finding and goes straight to Subtitles after transcription. Switch to the full workflow if you want to cut clips from a longer lecture.":
    "โหมดทำซับอย่างเดียวจะข้ามการค้นหาคลิปและไปยังหน้าซับไตเติลทันทีหลังถอดเสียง หากต้องการตัดคลิปจากบรรยายยาวให้สลับเป็นโหมดเต็ม",
  "Switch to full workflow": "สลับเป็นโหมดเต็ม",
  "Go to Subtitles": "ไปที่ซับไตเติล",
  "Output frame": "เฟรมผลลัพธ์",
  "Matches your clip's orientation automatically when loaded. You can still choose 9:16 or 16:9 anytime.":
    "ปรับสัดส่วนตามแนวของคลิปอัตโนมัติเมื่อโหลดไฟล์ และเลือกเปลี่ยนระหว่าง 9:16 หรือ 16:9 ได้ตลอดเวลา",
  "16:9 uses the whole frame.": "16:9 ใช้เต็มเฟรมวิดีโอ",
  "Step 3 next": "ต่อไปขั้นที่ 3",
  "Too short": "สั้นเกินไป",
  "Video is too short to export": "วิดีโอสั้นเกินไปสำหรับการส่งออก",
  "Clips must be at least 0.5 seconds long. Choose a longer video.":
    "คลิปต้องยาวอย่างน้อย 0.5 วินาที กรุณาเลือกวิดีโอที่ยาวกว่านี้",
  "Switch to Subtitles only": "สลับเป็นทำซับอย่างเดียว",
  "Switch to Find clips": "สลับเป็นโหมดค้นหาคลิป",
  "Switch to Subtitles only?": "สลับเป็นโหมดทำซับอย่างเดียว?",
  "Upload and transcribe your clip on Step 1 to start editing subtitles.":
    "อัปโหลดและถอดเสียงคลิปในขั้นที่ 1 เพื่อเริ่มแก้ไขซับไตเติล",
  "No speech was found in this clip. Re-transcribe on Step 1, or add a line where the playhead sits.":
    "ไม่พบเสียงพูดในคลิปนี้ ถอดเสียงใหม่ในขั้นที่ 1 หรือเพิ่มบรรทัดที่ตำแหน่งหัวเล่น",
  "Upload and transcribe your clip on Step 1 before exporting.":
    "อัปโหลดและถอดเสียงคลิปในขั้นที่ 1 ก่อนส่งออก",
  "Empty — files go to the exports folder next to the clip.":
    "เว้นว่าง — ไฟล์จะถูกบันทึกในโฟลเดอร์ exports ข้างไฟล์คลิป",

  // Skip subtitles (Step 3 + Step 4)
  "Skip subtitles": "ข้ามซับไตเติล",
  "No subtitles": "ไม่มีซับไตเติล",
  "Subtitles skipped": "ข้ามซับไตเติลแล้ว",
  "Subtitles skipped for this clip": "ข้ามซับไตเติลสำหรับคลิปนี้",
  "Turn subtitles back on": "เปิดใช้ซับไตเติลอีกครั้ง",
  "This clip will export without burned-in subtitles or an .SRT file. Your subtitle lines are saved if you turn them back on. You can still set aspect ratio, framing, and media inserts on the right.":
    "คลิปนี้จะส่งออกโดยไม่มีซับไตเติลฝังในวิดีโอและไม่มีไฟล์ .SRT บรรทัดซับไตเติลของคุณยังถูกเก็บไว้หากต้องการเปิดใช้อีกครั้ง คุณยังปรับสัดส่วน การจัดเฟรม และสื่อแทรกทางด้านขวาได้",
  "Subtitles skipped for all clips — click to edit or turn them back on":
    "ข้ามซับไตเติลสำหรับทุกคลิป — คลิกเพื่อแก้ไขหรือเปิดใช้อีกครั้ง",
  "Subtitles are skipped for all clips — no .SRT file will be saved.":
    "ข้ามซับไตเติลสำหรับทุกคลิป — จะไม่มีการบันทึกไฟล์ .SRT",
  "Also saves a separate .SRT file next to each subtitled video.":
    "บันทึกไฟล์ .SRT แยกต่างหากข้างวิดีโอที่มีซับไตเติลแต่ละไฟล์ด้วย",

  // Export queue selection (Step 4)
  "Not selected": "ไม่ได้เลือก",
  "Select all clips for rendering": "เลือกคลิปทั้งหมดสำหรับเรนเดอร์",
  "Select at least one clip in the queue to render.":
    "เลือกอย่างน้อยหนึ่งคลิปในคิวเพื่อเรนเดอร์",

  // Wave 5 additions & updated copy
  "Hardware encoding when available": "ใช้การเข้ารหัสฮาร์ดแวร์เมื่อพร้อมใช้งาน",
  "Hardware encoding: CPU only on this computer": "การเข้ารหัสฮาร์ดแวร์: ใช้ CPU เท่านั้นในเครื่องนี้",
  "Analysis model": "โมเดลวิเคราะห์",
  "Recitation & sentence breaks": "บทอ่านและจุดตัดประโยค",
  "Classifies each transcript segment, so the lecture is grouped before you reach Find Clips.":
    "จัดกลุ่มแต่ละช่วงของข้อความถอดเสียงก่อนเข้าสู่หน้าค้นหาคลิป",
  "Auto-save": "บันทึกอัตโนมัติ",
  "Auto-save and the temporary disk cache.": "การบันทึกอัตโนมัติและแคชชั่วคราวในดิสก์",
  "Every lecture is saved automatically after each edit, so you can resume at Step 2, 3 or 4.":
    "ทุกบทบรรยายจะบันทึกอัตโนมัติหลังแก้ไขแต่ละครั้ง เพื่อกลับมาทำต่อได้ที่ขั้นตอนที่ 2, 3 หรือ 4",
  "Session folder": "โฟลเดอร์เซสชัน",
  "Managed by the app. Deleting a lecture keeps it recoverable for 30 days.":
    "จัดการโดยแอป การลบบทบรรยายยังกู้คืนได้ภายใน 30 วัน",
  "Include API keys in backup": "รวมคีย์ API ในไฟล์สำรอง",
  "API keys are left blank in exported backups by default.":
    "โดยค่าเริ่มต้น คีย์ API จะถูกเว้นว่างในไฟล์สำรองที่ส่งออก",
  "Export or import glossaries, prompts and style presets (optionally including API keys). Font files themselves are not included — only the list of imported faces.":
    "ส่งออกหรือนำเข้าอภิธานศัพท์ พรอมป์ และพรีเซ็ตสไตล์ (เลือกได้ว่าจะรวมคีย์ API หรือไม่) ไม่รวมไฟล์ฟอนต์ — รวมเฉพาะรายชื่อฟอนต์ที่นำเข้า",
  "Leave the model empty to use the standard built-in path.":
    "เว้นช่องโมเดลว่างไว้เพื่อใช้การทำงานมาตรฐานที่มีอยู่แล้ว",
  "No new clips found": "ไม่พบคลิปใหม่",
  "Font removed": "ลบฟอนต์แล้ว",
  "Replacement removed": "ลบคำแทนที่แล้ว",
  "Same step": "ขั้นเท่ากัน",
  "Another session is currently rendering. Wait for it to finish or cancel it from Running tasks.":
    "มีเซสชันอื่นกำลังเรนเดอร์อยู่ รอให้เสร็จหรือยกเลิกจากรายการงานที่กำลังทำงาน",
  "Save session (.tafseer)": "บันทึกเซสชัน (.tafseer)",
  "Open session (.tafseer)": "เปิดเซสชัน (.tafseer)",
  "Check that everything is running": "ตรวจว่าทุกอย่างทำงานปกติ",
  "Unload from GPU memory after transcription": "คืนหน่วยความจำ GPU หลังถอดเสียง",
  "Show recent AI activity": "แสดงกิจกรรม AI ล่าสุด",
  "Show sessions sidebar": "แสดงแถบเซสชัน",
  "Hide sessions sidebar": "ซ่อนแถบเซสชัน",
  "Switch to": "สลับเป็น",
  "Export .SRT": "ส่งออก .SRT",
  "Editor toggles": "ตัวเลือกตัวแก้ไข",
  "App status": "สถานะแอป",
  Project: "โปรเจกต์",
  configuration: "การตั้งค่า",
  on: "เปิด",
  off: "ปิด",
};

let activeLocale: Locale = useSettingsStore.getState().uiLanguage;
useSettingsStore.subscribe((state) => {
  activeLocale = state.uiLanguage;
});

/** Translate a user-visible English string when a Thai entry exists. */
export function L(english: string): string {
  return activeLocale === "th" ? (TH_BY_EN[english] ?? english) : english;
}
