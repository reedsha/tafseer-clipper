/**
 * The effective editorial settings for the open session.
 *
 * A session created after the settings snapshot keeps its own copy, so a
 * global change never alters it. A session saved before the snapshot has none,
 * so it follows the globals — the old behavior, unchanged.
 */

import { useMemo } from "react";

import { useSettingsStore } from "@/store/settingsStore";
import { useProjectStore } from "@/store/projectStore";
import { seedProjectConfig } from "@/lib/projectConfig";
import type { ProjectConfig, ProjectStyle } from "@/lib/projectTypes";

/** The settings the open session actually uses. */
export function useSessionConfig(): ProjectConfig {
  const projectConfig = useProjectStore((state) => state.project?.config);
  const arabic = useSettingsStore((state) => state.arabic);
  const thai = useSettingsStore((state) => state.thai);
  const editor = useSettingsStore((state) => state.editor);
  const glossary = useSettingsStore((state) => state.glossary);

  const fallback = useMemo(
    () =>
      seedProjectConfig({
        arabic,
        thai,
        cutBufferSeconds: editor.cutBufferSeconds,
        autoPad: editor.autoPad,
        maxCharsPerLine: editor.maxCharsPerLine,
        subtitleMaxLines: editor.subtitleMaxLines,
        language: editor.language,
        glossary: glossary.map((entry) => ({ ...entry })),
      }),
    [arabic, thai, editor, glossary],
  );

  return projectConfig ?? fallback;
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
  const scoped = useProjectStore((state) => Boolean(state.project));

  function update(patch: Partial<ProjectConfig>): void {
    const settings = useSettingsStore.getState();
    // The defaults always follow: they seed the next session.
    const editorPatch: Parameters<typeof settings.updateEditor>[0] = {};
    if (patch.cutBufferSeconds !== undefined) editorPatch.cutBufferSeconds = patch.cutBufferSeconds;
    if (patch.autoPad !== undefined) editorPatch.autoPad = patch.autoPad;
    if (patch.maxCharsPerLine !== undefined) editorPatch.maxCharsPerLine = patch.maxCharsPerLine;
    if (patch.subtitleMaxLines !== undefined) editorPatch.subtitleMaxLines = patch.subtitleMaxLines;
    if (patch.language !== undefined) editorPatch.language = patch.language;
    if (Object.keys(editorPatch).length > 0) settings.updateEditor(editorPatch);
    const projectStore = useProjectStore.getState();
    if (projectStore.project) projectStore.updateProjectConfig(patch);
  }

  return {
    config,
    update,
    updateArabic: (patch) => {
      const settings = useSettingsStore.getState();
      settings.updateArabic(patch);
      const projectStore = useProjectStore.getState();
      if (projectStore.project) {
        const latest = projectStore.project.config?.arabic ?? settings.arabic;
        projectStore.updateProjectConfig({ arabic: { ...latest, ...patch } });
      }
    },
    updateThai: (patch) => {
      const settings = useSettingsStore.getState();
      settings.updateThai(patch);
      const projectStore = useProjectStore.getState();
      if (projectStore.project) {
        const latest = projectStore.project.config?.thai ?? settings.thai;
        projectStore.updateProjectConfig({ thai: { ...latest, ...patch } });
      }
    },
    scopedToSession: scoped,
  };
}
