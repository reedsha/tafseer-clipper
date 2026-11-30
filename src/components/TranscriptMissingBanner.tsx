import { useEffect } from "react";
import { AudioLines } from "lucide-react";

import { Button } from "@/components/ui/button";
import { L } from "@/lib/i18n";
import { useProjectStore } from "@/store/projectStore";
import { useUiStore } from "@/store/uiStore";

/**
 * Calm notice that the open session's transcript could not be found beside it.
 *
 * The transcript lives in its own file next to the session, so a session that
 * was copied on its own — or one whose transcript was removed — opens without
 * it. The session is still fully editable: the clips, subtitles and styles are
 * all in the session itself. Only the waveform and the clip-finding input are
 * gone, and the notice says so instead of failing silently.
 */
export function TranscriptMissingBanner() {
  const status = useProjectStore((state) => state.transcriptStatus);
  const project = useProjectStore((state) => state.project);
  const setStep = useProjectStore((state) => state.setStep);
  const openConfig = useUiStore((state) => state.openConfig);

  // A session that was never transcribed has nothing to report.
  const expected = Boolean(project?.transcriptId);
  const missing = status === "missing" || status === "mismatch";

  useEffect(() => {
    if (!missing) return;
    // The notice is informational; it must not steal focus from the editor.
  }, [missing]);

  if (!expected || !missing || !project) return null;

  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-border bg-card/60 px-4 py-2">
      <AudioLines className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
        {L("The transcript for this lecture is missing.")}{" "}
        <span className="text-muted-foreground/70">
          {L("Your clips, subtitles and styles are safe. Transcribe the lecture again to restore the waveform.")}
        </span>
      </p>
      <Button
        variant="outline"
        size="xs"
        onClick={() => {
          // Step 1 holds the transcription; its configuration is where the
          // engine for that job is chosen.
          setStep(1);
          openConfig(1);
        }}
      >
        {L("Transcribe again")}
      </Button>
    </div>
  );
}
