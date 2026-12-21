import { useEffect } from "react";
import { toast } from "sonner";
import {
  Activity,
  Captions,
  Cpu,
  Download,
  FilePlus2,
  FolderOpen,
  Gauge,
  History,
  KeyRound,
  Keyboard,
  Languages,
  PanelLeftClose,
  PanelLeftOpen,
  Package,
  PackageOpen,
  Save,
  Settings2,
} from "lucide-react";

import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { describeAcceleration, isGpuEncodingAvailable } from "@/lib/acceleration";
import { loadImportedFonts } from "@/lib/fonts";
import { L } from "@/lib/i18n";
import {
  isDesktopRuntime,
  openProjectFile,
  saveProjectFile,
  suggestProjectFileName,
} from "@/lib/projectFile";
import { projectStorage } from "@/lib/projectStorage";
import {
  BUNDLE_EXTENSION,
  canExportBundles,
  exportSessionBundle,
  importSessionBundle,
  registerBundleFonts,
} from "@/lib/sessionBundle";
import { isSubtitleOnlyProject, STEP_LABELS, type Resolution, type WizardStep } from "@/lib/projectTypes";
import { useProjectStore } from "@/store/projectStore";
import { useSettingsStore } from "@/store/settingsStore";
import { useUiStore, type SettingsSection } from "@/store/uiStore";

const STEPS: WizardStep[] = [1, 2, 3, 4];

const SETTINGS_ENTRIES: { section: SettingsSection; label: string; icon: typeof Cpu }[] = [
  { section: "connection", label: "Settings — AI connection (cloud & local)", icon: KeyRound },
  { section: "gpu", label: "Settings — GPU acceleration", icon: Cpu },
  { section: "storage", label: "Settings — storage & cache", icon: FolderOpen },
  { section: "engine", label: "Settings — engine & diagnostics", icon: Activity },
  { section: "language", label: "Settings — language", icon: Languages },
  { section: "backup", label: "Settings — backup & reset", icon: Save },
  { section: "updates", label: "Settings — updates", icon: Download },
  { section: "shortcuts", label: "Settings — keyboard shortcuts", icon: Keyboard },
];

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function CommandMenu() {
  const commandOpen = useUiStore((state) => state.commandOpen);
  const setCommandOpen = useUiStore((state) => state.setCommandOpen);
  const toggleCommand = useUiStore((state) => state.toggleCommand);
  const openSettings = useUiStore((state) => state.openSettings);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);
  const openConfig = useUiStore((state) => state.openConfig);
  const closeConfig = useUiStore((state) => state.closeConfig);
  const setAiActivityOpen = useUiStore((state) => state.setAiActivityOpen);
  const sidebarCollapsed = useUiStore((state) => state.sidebarCollapsed);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);

  const project = useProjectStore((state) => state.project);
  const createProject = useProjectStore((state) => state.createProject);
  const setStep = useProjectStore((state) => state.setStep);

  const editor = useSettingsStore((state) => state.editor);
  const whisper = useSettingsStore((state) => state.whisper);
  const updateEditor = useSettingsStore((state) => state.updateEditor);
  const updateWhisper = useSettingsStore((state) => state.updateWhisper);
  const refreshHealth = useSettingsStore((state) => state.refreshHealth);
  const sidecarHealth = useSettingsStore((state) => state.sidecar.health);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        toggleCommand();
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "b"
      ) {
        const target = event.target as HTMLElement | null;
        const inTextInput = Boolean(
          target &&
            (target.isContentEditable ||
              ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)),
        );
        if (inTextInput) return;
        event.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleCommand, toggleSidebar]);

  const run = (action: () => void | Promise<void>) => {
    setCommandOpen(false);
    void action();
  };

  async function handleSaveProject() {
    const current = useProjectStore.getState().project;
    if (!current) {
      toast.error("No session open", { description: "Start a session from Step 1." });
      return;
    }
    try {
      const result = await saveProjectFile(current);
      if (result === "saved") {
        const store = useProjectStore.getState();
        // Keep the managed session folder current on desktop too so closing
        // right after Save As never drops recent edits.
        if (isDesktopRuntime()) store.autosave();
        else store.markSaved();
        toast.success("Session saved", {
          description: suggestProjectFileName(current),
        });
      }
    } catch (error) {
      toast.error("Could not save session", { description: describeError(error) });
    }
  }

  async function handleOpenProject() {
    try {
      const opened = await openProjectFile();
      if (!opened) return;
      useProjectStore
        .getState()
        .openProject(opened.project, { transcriptStatus: opened.transcriptStatus });
      toast.success("Session opened", { description: opened.project.name });
    } catch (error) {
      toast.error("Could not open session", { description: describeError(error) });
    }
  }

  /**
   * Write a bundle of the open session: its own files plus the fonts its
   * styles reference, so another machine renders it the same way.
   */
  async function handleExportBundle() {
    const current = useProjectStore.getState().project;
    if (!current) {
      toast.error("No session open", { description: "Start a session from Step 1." });
      return;
    }
    try {
      // The bundle holds what is on disk, so the pending save is flushed
      // first: an exported bundle must not miss the last edit.
      const flushed = await useProjectStore.getState().flushPendingSaves(5_000);
      if (!flushed) {
        toast.error("Could not finish saving the session", {
          description: "Wait for auto-save to finish, then try exporting the bundle again.",
        });
        return;
      }
      const { save } = await import("@tauri-apps/plugin-dialog");
      const target = await save({
        defaultPath: `${current.name.replace(/[\\/:*?"<>|]/g, "-")}.${BUNDLE_EXTENSION}`,
        filters: [{ name: "Tafseer Session Bundle", extensions: ["zip"] }],
      });
      if (!target) return;
      await exportSessionBundle(
        current,
        useSettingsStore.getState().importedFonts,
        target,
      );
      toast.success("Session bundle exported", { description: target });
    } catch (error) {
      toast.error("Could not export the session bundle", { description: describeError(error) });
    }
  }

  /** Read a bundle and open the session it carries as a new session. */
  async function handleImportBundle() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        filters: [{ name: "Tafseer Session Bundle", extensions: ["zip"] }],
      });
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (!path) return;
      const imported = await importSessionBundle(path);
      if (imported.fonts.length > 0) {
        try {
          const fonts = await registerBundleFonts(imported.fonts);
          if (fonts.length > 0) {
            useSettingsStore.getState().setImportedFonts(fonts, null);
            await loadImportedFonts(fonts);
          }
        } catch {
          toast.warning("Imported fonts could not be registered yet", {
            description: "The session opened, but custom faces need the processing engine running.",
          });
        }
      }
      const resumed = await useProjectStore.getState().resumeRecent(imported.sessionId);
      if (!resumed) {
        throw new Error("Could not open the imported session.");
      }
      const opened = useProjectStore.getState().project;
      if (opened && isDesktopRuntime()) {
        void projectStorage.registerImported(opened);
      }
      toast.success("Session bundle imported", {
        description:
          imported.fonts.length > 0
            ? `${imported.name} · ${imported.fonts.length} font(s) installed`
            : imported.name,
      });
    } catch (error) {
      toast.error("Could not import the session bundle", { description: describeError(error) });
    }
  }

  async function handleHealthCheck() {
    await refreshHealth({ restartIfStopped: true });
    const sidecar = useSettingsStore.getState().sidecar;
    if (sidecar.status === "online" && sidecar.health) {
      const acceleration = describeAcceleration(sidecar.health);
      toast.success("Everything is running", {
        description: `Transcription: ${acceleration.transcription === "gpu" ? "GPU" : "CPU"}`,
      });
    } else {
      toast.error("The processing engine isn't responding", {
        description: sidecar.error ?? "Click Retry, or restart the app.",
      });
    }
  }

  // Settings → 4 · Export holds the defaults; the open project holds the live
  // value. Show the effective one so the palette can never lie about the
  // export that Step 3/4 will actually run.
  const resolution: Resolution = project?.export.resolution ?? editor.resolution;
  const useNvenc = project?.export.useNvenc ?? editor.useNvenc;
  // The stored flag is a preference; show whether GPU encoding is actually in
  // effect, so the palette never claims "on" on a machine falling back to CPU.
  const gpuEncodingAvailable = isGpuEncodingAvailable(describeAcceleration(sidecarHealth));
  const hardwareEncodingOn = useNvenc && gpuEncodingAvailable;
  const exportSrt = project?.export.exportSrt ?? editor.exportSrt;
  const aspectTarget = resolution === "1080x1920" ? "16:9" : "9:16";
  const nextResolution: Resolution = resolution === "1080x1920" ? "1920x1080" : "1080x1920";
  const subtitleOnly = isSubtitleOnlyProject(project);

  /** Persist a default *and* apply it to the open project (no sync-back). */
  const setExportDefault = (patch: {
    resolution?: Resolution;
    useNvenc?: boolean;
    exportSrt?: boolean;
  }) => {
    updateEditor(patch);
    useProjectStore.getState().applyExportDefaults(patch);
  };

  return (
    <CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
      <CommandInput placeholder="Jump to a step, toggle a setting, or open a panel…" />
      <CommandList>
        <CommandEmpty>No matching command.</CommandEmpty>

        <CommandGroup heading="Wizard">
          {STEPS.map((step) => (
            <CommandItem
              key={step}
              value={`step ${step} ${STEP_LABELS[step]}`}
              disabled={!project}
              onSelect={() =>
                run(() => {
                  setSettingsOpen(false);
                  closeConfig();
                  setStep(step);
                })
              }
            >
              <span className="flex size-4 items-center justify-center rounded-full border border-border text-[10px] tabular-nums text-muted-foreground">
                {step}
              </span>
              {L(STEP_LABELS[step])}
              {step === 2 && subtitleOnly ? (
                <span className="ml-auto text-[10px] text-muted-foreground">{L("Skipped")}</span>
              ) : null}
            </CommandItem>
          ))}
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading={L("Project")}>
          <CommandItem
            value="new session project"
            onSelect={() =>
              run(() => {
                setSettingsOpen(false);
                closeConfig();
                createProject();
              })
            }
          >
            <FilePlus2 />
            {L("New session")}
          </CommandItem>
          <CommandItem
            value="save session project tafseer"
            disabled={!project}
            onSelect={() => run(handleSaveProject)}
          >
            <Save />
            {L("Save session (.tafseer)")}
          </CommandItem>
          <CommandItem
            value="open session project tafseer"
            onSelect={() =>
              run(() => {
                setSettingsOpen(false);
                closeConfig();
                return handleOpenProject();
              })
            }
          >
            <FolderOpen />
            {L("Open session (.tafseer)")}
          </CommandItem>
          <CommandItem
            value="export session bundle zip share move"
            disabled={!project || !canExportBundles()}
            onSelect={() => run(handleExportBundle)}
          >
            <Package />
            Export session bundle (.zip)
          </CommandItem>
          <CommandItem
            value="import session bundle zip"
            disabled={!canExportBundles()}
            onSelect={() => run(handleImportBundle)}
          >
            <PackageOpen />
            Import session bundle (.zip)
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading="Settings">
          {SETTINGS_ENTRIES.map(({ section, label, icon: Icon }) => (
            <CommandItem
              key={section}
              value={`settings ${section} ${label}`}
              onSelect={() => run(() => openSettings(section))}
            >
              <Icon />
              {L(label)}
            </CommandItem>
          ))}
          {STEPS.map((step) => (
            <CommandItem
              key={`config-${step}`}
              value={`configuration ${step} ${STEP_LABELS[step]}`}
              disabled={!project || (step === 2 && subtitleOnly)}
              onSelect={() =>
                run(() => {
                  setSettingsOpen(false);
                  openConfig(step);
                })
              }
            >
              <Settings2 />
              {L(STEP_LABELS[step])} {L("configuration")}
            </CommandItem>
          ))}
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading={L("Editor toggles")}>
          <CommandItem
            value="sessions sidebar toggle collapse expand"
            onSelect={() => run(toggleSidebar)}
          >
            {sidebarCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            {sidebarCollapsed ? L("Show sessions sidebar") : L("Hide sessions sidebar")}
          </CommandItem>
          <CommandItem
            value={`aspect ratio ${aspectTarget}`}
            onSelect={() => run(() => setExportDefault({ resolution: nextResolution }))}
          >
            <Captions />
            {L("Switch to")} {aspectTarget}
          </CommandItem>
          <CommandItem
            value="hardware encoding gpu acceleration nvenc"
            disabled={!gpuEncodingAvailable}
            onSelect={() => run(() => setExportDefault({ useNvenc: !useNvenc }))}
          >
            <Cpu />
            {gpuEncodingAvailable
              ? `${L("Hardware encoding when available")}: ${hardwareEncodingOn ? L("on") : L("off")}`
              : L("Hardware encoding: CPU only on this computer")}
          </CommandItem>
          <CommandItem
            value="export srt subtitles"
            onSelect={() => run(() => setExportDefault({ exportSrt: !exportSrt }))}
          >
            <Download />
            {L("Export .SRT")}: {exportSrt ? L("on") : L("off")}
          </CommandItem>
          <CommandItem
            value="whisper unload gpu memory vram"
            onSelect={() => run(() => updateWhisper({ autoUnload: !whisper.autoUnload }))}
          >
            <Gauge />
            {L("Unload from GPU memory after transcription")}: {whisper.autoUnload ? L("on") : L("off")}
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading={L("App status")}>
          <CommandItem value="health sidecar status" onSelect={() => run(handleHealthCheck)}>
            <Activity />
            {L("Check that everything is running")}
          </CommandItem>
          <CommandItem
            value="ai activity recent runs model task"
            onSelect={() => run(() => setAiActivityOpen(true))}
          >
            <History />
            {L("Show recent AI activity")}
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
