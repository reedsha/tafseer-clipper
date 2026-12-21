"""FFmpeg subprocess runner: NVENC -> libx264 fallback, 9:16 blur-fill, SSE.

Every FFmpeg invocation in the application lives here.  The renderer builds the
filtergraph from the plan (Section 6B), burns the dual-style ``.ass`` with
``fontsdir`` pointing at the imported font directory, and yields progress
dictionaries that ``main.py`` forwards as Server-Sent Events.
"""

from __future__ import annotations

import contextlib
import logging
import math
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from collections.abc import Iterator
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import config
from services import subtitle_gen
from services.cancel import JobCancelled

logger = logging.getLogger("tafseer.renderer")

CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0


class RenderError(RuntimeError):
    """Raised when FFmpeg cannot produce the requested clip."""

    def __init__(self, message: str, *, fallback_allowed: bool = True) -> None:
        super().__init__(message)
        self.fallback_allowed = fallback_allowed


# --------------------------------------------------------------------------- #
# Active subprocess registry
# --------------------------------------------------------------------------- #
# The sidecar is stopped by Tauri (SIGTERM/ctrl-break) while a batch may be
# encoding; the FastAPI lifespan shutdown hook calls
# :func:`terminate_active_processes` so no ffmpeg.exe is left running.
_ACTIVE_LOCK = threading.Lock()
_ACTIVE_PROCESSES: set[subprocess.Popen] = set()


def _register_process(process: subprocess.Popen) -> None:
    with _ACTIVE_LOCK:
        _ACTIVE_PROCESSES.add(process)


def _unregister_process(process: subprocess.Popen) -> None:
    with _ACTIVE_LOCK:
        _ACTIVE_PROCESSES.discard(process)


def _kill_process(process: subprocess.Popen) -> None:
    """Terminate FFmpeg, tolerating a process that already exited."""
    if process.poll() is not None:
        return
    try:
        process.kill()
    except OSError:  # pragma: no cover - dead process on Windows
        pass


def terminate_active_processes() -> int:
    """Kill every FFmpeg process still running; returns how many were killed."""
    with _ACTIVE_LOCK:
        processes = list(_ACTIVE_PROCESSES)
        _ACTIVE_PROCESSES.clear()
    killed = 0
    for process in processes:
        if process.poll() is None:
            _kill_process(process)
            killed += 1
    return killed


# --------------------------------------------------------------------------- #
# Encoder capability
# --------------------------------------------------------------------------- #
@lru_cache(maxsize=8)
def encoder_available(encoder: str) -> bool:
    """True when the bundled FFmpeg was compiled with ``encoder``."""
    ffmpeg = config.ffmpeg_path()
    if not ffmpeg:
        return False
    try:
        completed = subprocess.run(
            [ffmpeg, "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            errors="replace",
            timeout=20,
            check=False,
            creationflags=CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return re.search(rf"\s{re.escape(encoder)}\s", completed.stdout or "") is not None


#: Machine-readable reasons ``nvenc_probe`` reports when hardware encoding is
#: unavailable (additive ``/health.acceleration.encoding_reason``).
NVENC_REASONS = (
    "ffmpeg-missing",
    "encoder-not-compiled",
    "driver-too-old",
    "no-capable-device",
    "probe-timeout",
    "probe-failed",
)

_NVENC_PROBE_TIMEOUT = 30.0
_NVENC_TRANSIENT_TTL = 15.0
_nvenc_probe_lock = threading.Lock()
_nvenc_probe_cache: dict | None = None


def classify_nvenc_failure(stderr: str) -> str:
    """Map FFmpeg's NVENC error output to one of :data:`NVENC_REASONS`.

    Old drivers only reveal themselves when the encoder is opened
    (``Driver does not support the required nvenc API version`` / ``minimum
    required Nvidia driver``); adapters without an encoder report ``No capable
    devices found`` or ``OpenEncodeSessionEx failed``.
    """
    text = (stderr or "").lower()
    if (
        "required nvenc api version" in text
        or "minimum required nvidia driver" in text
        or "driver does not support" in text
        or "nvenc api version" in text
    ):
        return "driver-too-old"
    if (
        "no capable devices found" in text
        or "openencodesessionex failed" in text
        or "no nvenc capable devices" in text
        or ("cannot load" in text and ("cuda" in text or "nvencodeapi" in text))
        or "cuinit" in text
    ):
        return "no-capable-device"
    return "probe-failed"


def _probe_detail(stderr: str) -> str | None:
    """Last meaningful stderr line (diagnostics only, length-bounded)."""
    lines = [line.strip() for line in (stderr or "").splitlines() if line.strip()]
    if not lines:
        return None
    # Prefer the line that names the actual failure over a trailing summary.
    for line in lines:
        lowered = line.lower()
        if "driver" in lowered or "capable" in lowered or "nvenc" in lowered:
            return line[:300]
    return lines[-1][:300]


def _run_nvenc_probe() -> dict:
    if not config.ffmpeg_path():
        return {"ok": False, "reason": "ffmpeg-missing", "detail": None, "cacheable": True}
    if not encoder_available("h264_nvenc"):
        return {
            "ok": False,
            "reason": "encoder-not-compiled",
            "detail": "h264_nvenc is not compiled into the bundled FFmpeg",
            "cacheable": True,
        }
    ffmpeg = config.ffmpeg_path()
    try:
        completed = subprocess.run(
            [
                ffmpeg,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=256x144:r=25",
                "-frames:v",
                "1",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p5",
                "-rc",
                "vbr",
                "-cq",
                "21",
                "-b:v",
                "0",
                "-profile:v",
                "high",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            errors="replace",
            timeout=_NVENC_PROBE_TIMEOUT,
            check=False,
            creationflags=CREATE_NO_WINDOW,
        )
    except subprocess.TimeoutExpired:
        # A GPU waking from a low-power state can be slow once; never pin
        # that to the whole session.
        return {
            "ok": False,
            "reason": "probe-timeout",
            "detail": f"test encode did not finish within {_NVENC_PROBE_TIMEOUT:.0f}s",
            "cacheable": False,
        }
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "reason": "probe-failed", "detail": str(exc)[:300], "cacheable": False}
    if completed.returncode == 0:
        return {"ok": True, "reason": None, "detail": None, "cacheable": True}
    stderr = completed.stderr or ""
    return {
        "ok": False,
        "reason": classify_nvenc_failure(stderr),
        "detail": _probe_detail(stderr) or f"exit {completed.returncode}",
        "cacheable": True,
    }


def nvenc_probe() -> dict:
    """Probe NVENC for real and say *why* it is unavailable.

    A compiled-in encoder is not enough - old drivers report
    ``Driver does not support the required nvenc API version`` only when the
    encoder is actually opened, so a one-frame null encode is the only reliable
    signal.  Definite results are cached for the process lifetime (cleared by
    :func:`clear_capability_cache`, i.e. ``/health?refresh=1``); timeouts and
    spawn errors are held for only a few seconds so a slow first wake-up can
    recover.

    Returns ``{"ok": bool, "reason": str | None, "detail": str | None}``.
    """
    global _nvenc_probe_cache
    with _nvenc_probe_lock:
        if _nvenc_probe_cache is not None:
            expires = _nvenc_probe_cache.get("_expires")
            if expires is None or time.monotonic() < expires:
                return {k: v for k, v in _nvenc_probe_cache.items() if k != "_expires"}
        result = _run_nvenc_probe()
        cacheable = result.pop("cacheable", False)
        if result["ok"]:
            logger.info("hardware encoding available (h264_nvenc)")
        else:
            logger.warning(
                "hardware encoding unavailable: reason=%s detail=%s",
                result["reason"],
                result["detail"],
            )
        # Transient failures are held only briefly so concurrent /health
        # callers share one probe, then retried on the next check.
        _nvenc_probe_cache = dict(result)
        if not cacheable:
            _nvenc_probe_cache["_expires"] = time.monotonic() + _NVENC_TRANSIENT_TTL
        return dict(result)


def nvenc_available() -> bool:
    """True when the hardware encoder accepted a test frame (see :func:`nvenc_probe`)."""
    return bool(nvenc_probe()["ok"])


def clear_capability_cache() -> None:
    global _nvenc_probe_cache
    encoder_available.cache_clear()
    with _nvenc_probe_lock:
        _nvenc_probe_cache = None


# --------------------------------------------------------------------------- #
# Path / filter escaping
# --------------------------------------------------------------------------- #
def escape_filter_path(path: str | Path) -> str:
    """Escape a Windows path for use inside an FFmpeg filtergraph value.

    Forward slashes are accepted everywhere; ``:`` separates filter options so
    it must be escaped even inside single quotes.  Brackets/commas/semicolons
    are left untouched: inside single quotes FFmpeg keeps a leading backslash
    literally, which corrupts Windows paths.
    """
    text = str(Path(path).resolve()).replace("\\", "/")
    text = text.replace(":", "\\:")
    # Inside FFmpeg single-quoted filter values, \' is NOT an escape — close
    # the quote, emit an escaped apostrophe, and reopen the quote.
    text = text.replace("'", "'\\\\\\''")
    return text


@dataclass(slots=True)
class InsertSpec:
    """Visual insert footage (image or muted video) overlaid on the clip."""

    path: Path
    kind: str  # "image" | "video"
    start: float
    end: float
    source_start: float = 0.0
    x: float = 0.0
    y: float = 0.0
    width: float = 1.0
    height: float = 1.0
    fit: str = "cover"  # "cover" | "blur-fill" | "contain"
    muted: bool = True
    fade: float = 0.0


def build_filtergraph(
    *,
    resolution: str,
    framing: str,
    ass_path: str | Path | None = None,
    fonts_dir: str | Path | None = None,
    inserts: tuple[InsertSpec, ...] = (),
) -> str:
    """Return the ``-filter_complex`` graph for one clip.

    ``blur-fill`` (plan default) preserves the lecture slide inside a blurred
    9:16 background; ``center-crop`` fills the frame by cropping.
    When ``inserts`` are provided, each insert is scaled/positioned into its
    export box and overlaid before the final ``ass`` burn-in (if any) so
    subtitles always stay on top. When ``ass_path`` is ``None``, the ``ass``
    burn-in stage is omitted entirely.
    """
    width, height = subtitle_gen.parse_resolution(resolution)
    ass: str | None = None
    if ass_path is not None:
        resolved_fonts = fonts_dir if fonts_dir is not None else config.fonts_dir()
        ass = (
            f"ass=filename='{escape_filter_path(ass_path)}'"
            f":fontsdir='{escape_filter_path(resolved_fonts)}'"
        )

    blur_w = max(2, (width // 4) // 2 * 2)
    blur_h = max(2, (height // 4) // 2 * 2)
    norm_sar = "scale=trunc(iw*sar/2)*2:ih,setsar=1"
    if not inserts:
        if framing == "blur-fill":
            tail = f",{ass}" if ass is not None else ",setsar=1"
            return (
                f"[0:v]setpts=PTS-STARTPTS,{norm_sar},split=2[main][bg];"
                f"[bg]scale={blur_w}:{blur_h}:force_original_aspect_ratio=increase,"
                f"crop={blur_w}:{blur_h},boxblur=5:3,"
                f"scale={width}:{height}:flags=bilinear,setsar=1[blurred];"
                f"[main]scale={width}:{height}:force_original_aspect_ratio=decrease:"
                f"force_divisible_by=2:flags=lanczos,setsar=1[fg];"
                f"[blurred][fg]overlay=(W-w)/2:(H-h)/2{tail}[outv]"
            )

        if framing == "center-crop":
            tail = f",{ass}" if ass is not None else ""
            return (
                f"[0:v]setpts=PTS-STARTPTS,{norm_sar},"
                f"scale={width}:{height}:force_original_aspect_ratio=increase,"
                f"crop={width}:{height},setsar=1{tail}[outv]"
            )

        raise RenderError(f"Unsupported framing mode '{framing}'", fallback_allowed=False)

    parts: list[str] = []
    if framing == "blur-fill":
        parts.append(
            f"[0:v]setpts=PTS-STARTPTS,{norm_sar},split=2[main][bg];"
            f"[bg]scale={blur_w}:{blur_h}:force_original_aspect_ratio=increase,"
            f"crop={blur_w}:{blur_h},boxblur=5:3,"
            f"scale={width}:{height}:flags=bilinear,setsar=1[blurred];"
            f"[main]scale={width}:{height}:force_original_aspect_ratio=decrease:"
            f"force_divisible_by=2:flags=lanczos,setsar=1[fg];"
            f"[blurred][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[base0]"
        )
    elif framing == "center-crop":
        parts.append(
            f"[0:v]setpts=PTS-STARTPTS,{norm_sar},"
            f"scale={width}:{height}:force_original_aspect_ratio=increase,"
            f"crop={width}:{height},setsar=1[base0]"
        )
    else:
        raise RenderError(f"Unsupported framing mode '{framing}'", fallback_allowed=False)

    for idx, ins in enumerate(inserts):
        input_idx = idx + 1
        bw = max(2, min(width, round(ins.width * width / 2) * 2))
        bh = max(2, min(height, round(ins.height * height / 2) * 2))
        bx = max(0, min(width - bw, round(ins.x * width)))
        by = max(0, min(height - bh, round(ins.y * height)))
        suffix = ins.path.suffix.lower()
        is_static_image = ins.kind == "image" and suffix != ".gif"
        dur = max(0.05, ins.end - ins.start)
        needs_alpha = (
            ins.fade > 0
            or ins.fit == "contain"
            or suffix in {".png", ".webp", ".gif"}
        )

        ins_label = f"ins_{idx}"
        if ins.fit == "blur-fill":
            min_dim = min(bw, bh)
            if min_dim >= 6:
                blur_r = max(1, min(20, min_dim // 4 - 1))
                cr = max(0, min(blur_r, min_dim // 4 - 1))
                blur_expr = f"boxblur={blur_r}:5:cr={cr}:cp=5,"
            else:
                blur_expr = ""
            parts.append(
                f"[{input_idx}:v]{norm_sar},split=2[ib_m_{idx}][ib_b_{idx}];"
                f"[ib_b_{idx}]scale={bw}:{bh}:force_original_aspect_ratio=increase,"
                f"crop={bw}:{bh},{blur_expr}setsar=1[ib_blur_{idx}];"
                f"[ib_m_{idx}]scale={bw}:{bh}:force_original_aspect_ratio=decrease:"
                f"force_divisible_by=2:flags=lanczos,setsar=1[ib_fg_{idx}];"
                f"[ib_blur_{idx}][ib_fg_{idx}]overlay=(W-w)/2:(H-h)/2,setsar=1[{ins_label}_raw]"
            )
        elif ins.fit == "contain":
            parts.append(
                f"[{input_idx}:v]{norm_sar},scale={bw}:{bh}:force_original_aspect_ratio=decrease:"
                f"force_divisible_by=2:flags=lanczos,setsar=1[{ins_label}_raw]"
            )
        else:
            parts.append(
                f"[{input_idx}:v]{norm_sar},scale={bw}:{bh}:force_original_aspect_ratio=increase:"
                f"flags=lanczos,crop={bw}:{bh},setsar=1[{ins_label}_raw]"
            )

        post_filters: list[str] = []
        if is_static_image and ins.fade > 0 and dur >= 0.1:
            # Preprocess static image once, then loop cheap frames for fade.
            post_filters.append("loop=loop=-1:size=1:start=0,setpts=N/25/TB")
        if needs_alpha:
            post_filters.append("format=yuva420p")
        if not (is_static_image and ins.fade > 0 and dur >= 0.1):
            post_filters.append(f"setpts=PTS-STARTPTS+{ins.start:.3f}/TB")
        else:
            post_filters.append(f"setpts=PTS+{ins.start:.3f}/TB")
        if ins.fade > 0 and dur >= 0.1:
            fade_d = min(ins.fade, dur / 2.0)
            out_st = max(ins.start, ins.end - fade_d)
            post_filters.append(
                f"fade=t=in:st={ins.start:.3f}:d={fade_d:.3f}:alpha=1,"
                f"fade=t=out:st={out_st:.3f}:d={fade_d:.3f}:alpha=1"
            )
        parts.append(f"[{ins_label}_raw]{','.join(post_filters)}[{ins_label}]")

        if ins.fit == "contain":
            ox = f"{bx}+({bw}-overlay_w)/2"
            oy = f"{by}+({bh}-overlay_h)/2"
        else:
            ox = str(bx)
            oy = str(by)
        out_label = "[outv]" if (ass is None and idx == len(inserts) - 1) else f"[base{idx + 1}]"
        parts.append(
            f"[base{idx}][{ins_label}]overlay=x={ox}:y={oy}:shortest=0:"
            f"eof_action=repeat:enable='between(t,{ins.start:.3f},{ins.end:.3f})'{out_label}"
        )

    if ass is not None:
        parts.append(f"[base{len(inserts)}]{ass}[outv]")
    return ";".join(parts)


# --------------------------------------------------------------------------- #
# Command construction
# --------------------------------------------------------------------------- #
@dataclass(slots=True)
class EncodeSettings:
    encoder: str
    args: list[str]


def encode_settings(encoder: str) -> EncodeSettings:
    if encoder == "h264_nvenc":
        return EncodeSettings(
            encoder=encoder,
            args=[
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p5",
                "-rc",
                "vbr",
                "-cq",
                "21",
                "-b:v",
                "0",
                "-pix_fmt",
                "yuv420p",
                "-profile:v",
                "high",
            ],
        )
    return EncodeSettings(
        encoder="libx264",
        args=[
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-profile:v",
            "high",
        ],
    )


def build_ffmpeg_args(
    *,
    ffmpeg: str,
    source: Path,
    output: Path,
    filtergraph: str,
    start: float,
    duration: float,
    encoder: str,
    audio_bitrate: str = "192k",
    threads: int = 0,
    inserts: tuple[InsertSpec, ...] = (),
) -> list[str]:
    args = [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{max(0.0, start):.3f}",
        "-t",
        f"{max(0.05, duration):.3f}",
        "-i",
        str(source),
    ]
    for ins in inserts:
        ins_dur = max(0.05, ins.end - ins.start)
        if ins.kind == "image":
            if ins.path.suffix.lower() == ".gif":
                args += [
                    "-ignore_loop",
                    "0",
                    "-t",
                    f"{ins_dur:.3f}",
                    "-i",
                    str(ins.path),
                ]
            else:
                # Feed a single decoded frame; filtergraph handles loop/fade or
                # overlay eof_action=repeat handles static hold.
                args += ["-i", str(ins.path)]
        else:
            args += [
                "-ss",
                f"{max(0.0, ins.source_start):.3f}",
                "-t",
                f"{ins_dur:.3f}",
                "-i",
                str(ins.path),
            ]
    args += [
        "-filter_complex",
        filtergraph,
        "-map",
        "[outv]",
        "-map",
        "0:a?",
        "-sn",
        "-dn",
        "-t",
        f"{max(0.05, duration):.3f}",
    ]
    args += encode_settings(encoder).args
    if threads > 0:
        args += ["-threads", str(threads)]
    args += [
        "-c:a",
        "aac",
        "-b:a",
        audio_bitrate,
        "-ar",
        "48000",
        "-movflags",
        "+faststart",
        "-progress",
        "pipe:1",
        "-nostats",
        str(output),
    ]
    return args


# --------------------------------------------------------------------------- #
# Rendering
# --------------------------------------------------------------------------- #
@dataclass(slots=True)
class RenderJob:
    source: Path
    output: Path
    start: float
    duration: float
    resolution: str
    framing: str
    ass_path: Path | None
    fonts_dir: Path
    use_nvenc: bool = True
    audio_bitrate: str = "192k"
    timeout: float | None = None
    inserts: tuple[InsertSpec, ...] = ()


def _drain_stderr(stream, sink: deque[str]) -> None:
    try:
        for line in stream:
            line = line.rstrip()
            if line:
                sink.append(line)
    except (ValueError, OSError):  # pragma: no cover - pipe closed early
        pass


@dataclass(slots=True)
class _WatchdogState:
    timed_out: bool = False


def _start_watchdog(
    process: subprocess.Popen, timeout: float, state: _WatchdogState
) -> threading.Thread:
    """Kill ``process`` when it runs longer than ``timeout`` seconds.

    A blocking ``for line in process.stdout`` can never notice the deadline
    itself (a wedged FFmpeg may emit no progress lines at all), so the wall
    clock is enforced from a daemon thread instead.
    """

    def watch() -> None:
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            state.timed_out = True
            logger.warning(
                "FFmpeg exceeded the %.0fs watchdog; terminating it", timeout
            )
            _kill_process(process)
        except Exception:  # pragma: no cover - defensive
            pass

    thread = threading.Thread(target=watch, name="ffmpeg-watchdog", daemon=True)
    thread.start()
    return thread


def _run_once(
    job: RenderJob,
    encoder: str,
    ffmpeg: str,
    *,
    cancel_event: threading.Event | None = None,
) -> Iterator[dict]:
    if cancel_event is not None and cancel_event.is_set():
        raise JobCancelled("Render cancelled before starting FFmpeg.")
    graph = build_filtergraph(
        resolution=job.resolution,
        framing=job.framing,
        ass_path=job.ass_path,
        fonts_dir=job.fonts_dir,
        inserts=job.inserts,
    )
    # Render into a hidden sibling file in the same directory so a failed,
    # cancelled, or timed-out FFmpeg run never leaves a truncated target MP4 or
    # destroys an existing output on re-render; os.replace promotes atomically.
    staging = job.output.with_name(
        f".{job.output.stem}.rendering.{uuid.uuid4().hex[:8]}{job.output.suffix}"
    )
    args = build_ffmpeg_args(
        ffmpeg=ffmpeg,
        source=job.source,
        output=staging,
        filtergraph=graph,
        start=job.start,
        duration=job.duration,
        encoder=encoder,
        audio_bitrate=job.audio_bitrate,
        inserts=job.inserts,
    )

    try:
        job.output.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise RenderError(
            f"Cannot create the output directory '{job.output.parent}': {exc}",
            fallback_allowed=False,
        ) from exc
    stderr_tail: deque[str] = deque(maxlen=40)
    started = time.monotonic()

    try:
        process = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            creationflags=CREATE_NO_WINDOW,
        )
    except OSError as exc:
        raise RenderError(f"Could not start FFmpeg: {exc}", fallback_allowed=False) from exc

    _register_process(process)

    reader = threading.Thread(
        target=_drain_stderr, args=(process.stderr, stderr_tail), daemon=True
    )
    reader.start()

    timeout = job.timeout if job.timeout and job.timeout > 0 else config.render_clip_timeout()
    timeout = max(1.0, float(timeout))
    state = _WatchdogState()
    watchdog = _start_watchdog(process, timeout, state)

    stop_cancel_watch = threading.Event()
    cancel_thread: threading.Thread | None = None
    if cancel_event is not None:
        def _watch_cancel() -> None:
            while not stop_cancel_watch.is_set() and process.poll() is None:
                if cancel_event.is_set():
                    _kill_process(process)
                    return
                stop_cancel_watch.wait(0.1)

        cancel_thread = threading.Thread(
            target=_watch_cancel, name="render-cancel-watch", daemon=True
        )
        cancel_thread.start()

    total = max(0.05, float(job.duration))
    last_ratio = -1.0
    last_emit = 0.0
    returncode = -1
    completed = False
    replace_error: OSError | None = None
    cancelled = False

    try:
        assert process.stdout is not None
        for raw_line in process.stdout:
            if cancel_event is not None and cancel_event.is_set():
                cancelled = True
                _kill_process(process)
                break
            key, _, value = raw_line.strip().partition("=")
            ratio = last_ratio
            if key == "out_time_us":
                try:
                    out_time_us = float(value)
                except ValueError:
                    continue
                if not math.isfinite(out_time_us) or out_time_us < 0:
                    continue
                ratio = min(1.0, max(0.0, out_time_us / 1_000_000.0 / total))
            elif key == "progress" and value == "end":
                ratio = 1.0
            else:
                continue

            now = time.monotonic()
            if ratio >= last_ratio + 0.01 or now - last_emit >= 1.0 or ratio >= 1.0:
                last_ratio = ratio
                last_emit = now
                yield {
                    "stage": "encoding",
                    "encoder": encoder,
                    "clip_progress": round(ratio, 4),
                    "elapsed": round(now - started, 2),
                }
    except GeneratorExit:
        cancelled = True
        _kill_process(process)
        raise
    except BaseException:
        _kill_process(process)
        raise
    finally:
        stop_cancel_watch.set()
        _unregister_process(process)
        returncode = process.wait()
        if cancel_thread is not None:
            cancel_thread.join(timeout=2)
        watchdog.join(timeout=5)
        reader.join(timeout=5)
        if cancel_event is not None and cancel_event.is_set():
            cancelled = True
        if (
            not cancelled
            and returncode == 0
            and staging.is_file()
            and staging.stat().st_size > 0
        ):
            try:
                os.replace(staging, job.output)
                completed = True
            except OSError as exc:
                replace_error = exc
                logger.warning("Could not finalize rendered output %s: %s", job.output, exc)
                with contextlib.suppress(OSError):
                    staging.unlink(missing_ok=True)
        else:
            try:
                staging.unlink(missing_ok=True)
            except OSError as exc:
                logger.warning("Could not remove partial staging output %s: %s", staging, exc)

    if cancelled:
        raise JobCancelled("Render cancelled by client.")

    if state.timed_out:
        detail = " | ".join(list(stderr_tail)[-3:]) or "no FFmpeg output"
        raise RenderError(
            f"{encoder} was still running after {timeout:.0f}s and was "
            f"terminated by the watchdog: {detail}",
            fallback_allowed=False,
        )

    if replace_error is not None:
        raise RenderError(
            f"Could not write output file '{job.output}' ({replace_error}). "
            "Close any player holding the file open and retry.",
            fallback_allowed=False,
        )

    if returncode != 0 or not completed or not job.output.is_file():
        detail = " | ".join(list(stderr_tail)[-3:]) or "unknown FFmpeg error"
        lowered = detail.lower()
        non_encoder_err = any(
            token in lowered
            for token in (
                "no such file or directory",
                "permission denied",
                "invalid argument",
                "error initializing complex filters",
                "no such filter",
                "option not found",
                "invalid data found",
                "cannot find a matching stream",
            )
        )
        raise RenderError(
            f"{encoder} failed (exit {returncode}): {detail}",
            fallback_allowed=not non_encoder_err,
        )


def render(
    job: RenderJob,
    *,
    cancel_event: threading.Event | None = None,
) -> Iterator[dict]:
    """Render one clip, yielding progress dicts; NVENC falls back to CPU.

    The fallback re-runs the whole clip with ``libx264`` only when NVENC itself
    fails (missing GPU, driver mismatch, session limit) — never on file locks,
    timeouts, cancellations, or filtergraph errors.
    """
    ffmpeg = config.ffmpeg_path()
    if not ffmpeg:
        raise RenderError(
            "ffmpeg.exe was not found. Place it in src-tauri/binaries/ or set "
            "TAFSEER_FFMPEG.",
            fallback_allowed=False,
        )
    if not job.source.is_file():
        raise RenderError(f"Source video not found: {job.source}", fallback_allowed=False)
    if job.ass_path is not None and not job.ass_path.is_file():
        raise RenderError(f"Subtitle file not found: {job.ass_path}", fallback_allowed=False)
    for ins in job.inserts:
        if not ins.path.is_file():
            raise RenderError(f"Insert media not found: {ins.path}", fallback_allowed=False)

    attempts: list[str] = []
    if job.use_nvenc:
        if nvenc_available():
            attempts.append("h264_nvenc")
        else:
            yield {
                "stage": "fallback",
                "encoder": "libx264",
                "failed_encoder": "h264_nvenc",
                "clip_progress": 0.0,
                "reason": (
                    "NVENC is not available on this machine (GPU/driver probe "
                    "failed); using libx264."
                ),
            }
    attempts.append("libx264")

    last_error: RenderError | None = None
    for attempt_index, encoder in enumerate(attempts):
        try:
            yield from _run_once(job, encoder, ffmpeg, cancel_event=cancel_event)
        except JobCancelled:
            raise
        except RenderError as exc:
            last_error = exc
            if not exc.fallback_allowed or attempt_index + 1 >= len(attempts):
                break
            logger.warning("encoder %s failed, falling back: %s", encoder, exc)
            yield {
                "stage": "fallback",
                "encoder": attempts[attempt_index + 1],
                "failed_encoder": encoder,
                "clip_progress": 0.0,
                "reason": str(exc)[:300],
            }
            continue
        else:
            yield {
                "stage": "encoded",
                "encoder": encoder,
                "clip_progress": 1.0,
                "output_path": str(job.output),
            }
            return

    raise last_error or RenderError("FFmpeg could not render the clip", fallback_allowed=False)
