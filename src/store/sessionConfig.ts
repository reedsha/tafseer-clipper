/**
 * The effective editorial settings for the open session.
 *
 * A session created after the settings snapshot keeps its own copy, so a
 * global change never alters it. A session saved before the snapshot has none,
 * so it follows the globals — the old behavior, unchanged.
 */

import { useSettingsStore } from "@/store/settingsStore";
import { useProjectStore } from "@/store/projectStore";
import { seedProjectConfig } from "@/lib/projectConfig";
import type { ProjectConfig, ProjectStyle } from "@/lib/projectTypes";

/** The settings the open session actually uses. */
export function useSessionConfig(): ProjectConfig {
  const project = useProjectStore((state) => state.project);
  const arabic = useSettingsStore((state) => state.arabic);
  const thai = useSettingsStore((state) => state.thai);
  const editor = useSettingsStore((state) => state.editor);
  const glossary = useSettingsStore((state) => state.glossary);

  if (project?.config) return project.config;
  return seedProjectConfig({
    arabic,
    thai,
    cutBufferSeconds: editor.cutBufferSeconds,
    autoPad: editor.autoPad,
    maxCharsPerLine: editor.maxCharsPerLine,
    subtitleMaxLines: editor.subtitleMaxLines,
    language: editor.language,
    glossary: glossary.map((entry) => ({ ...entry })),
  });
}

/**
 * The settings a configuration screen edits.
 *
 * With a session open, an edit changes that session's own copy **and** the
 * global defaults, because the defaults are what the next session starts
 * from. Sessions already created keep their own copy, so restyling one
 * session never changes another.
 */
export function useEditableConfig(): {
  config: ProjectConfig;
  update: (patch: Partial<ProjectConfig>) => void;
  updateArabic: (patch: Partial<ProjectStyle>) => void;
  updateThai: (patch: Partial<ProjectStyle>) => void;
  /** `true` when the edits also land in the open session. */
  scopedToSession: boolean;
} {
  const config = useSessionConfig();
  const project = useProjectStore((state) => state.project);
  const updateProjectConfig = useProjectStore((state) => state.updateProjectConfig);
  const updateArabicGlobally = useSettingsStore((state) => state.updateArabic);
  const updateThaiGlobally = useSettingsStore((state) => state.updateThai);
  const updateEditorGlobally = useSettingsStore((state) => state.updateEditor);

  const scoped = Boolean(project);

  function update(patch: Partial<ProjectConfig>): void {
    // The defaults always follow: they seed the next session.
    const editorPatch: Parameters<typeof updateEditorGlobally>[0] = {};
    if (patch.cutBufferSeconds !== undefined) editorPatch.cutBufferSeconds = patch.cutBufferSeconds;
    if (patch.autoPad !== undefined) editorPatch.autoPad = patch.autoPad;
    if (patch.maxCharsPerLine !== undefined) editorPatch.maxCharsPerLine = patch.maxCharsPerLine;
    if (patch.subtitleMaxLines !== undefined) editorPatch.subtitleMaxLines = patch.subtitleMaxLines;
    if (patch.language !== undefined) editorPatch.language = patch.language;
    if (Object.keys(editorPatch).length > 0) updateEditorGlobally(editorPatch);
    if (project) updateProjectConfig(patch);
  }

  return {
    config,
    update,
    updateArabic: (patch) => {
      updateArabicGlobally(patch);
      if (project) {
        updateProjectConfig({ arabic: { ...config.arabic, ...patch } });
      }
    },
    updateThai: (patch) => {
      updateThaiGlobally(patch);
      if (project) {
        updateProjectConfig({ thai: { ...config.thai, ...patch } });
      }
    },
    scopedToSession: scoped,
  };
}
