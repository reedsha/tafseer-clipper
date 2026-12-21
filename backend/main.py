"""FastAPI sidecar for Tafseer Clipper (localhost:8008).

Exposes exactly the seven endpoints allowed by the architecture contract:

1. ``GET  /health``
2. ``POST /extract-and-transcribe``
3. ``POST /discover-clips``
4. ``POST /verify-arabic``
5. ``POST /fonts/import``
6. ``POST /render-batch``  (Server-Sent Events)
7. ``POST /list-models``   (model discovery for the Settings selectors)

All heavy lifting (FFmpeg, Whisper, LLM calls) happens here, never in the
frontend.  Configuration defaults come from the environment; per-request
overrides mirror the Settings drawer.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import inspect
import json
import logging
import math
import multiprocessing
import os
import re
import shutil
import sys
import threading
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any, Literal, TypeVar
from urllib.parse import urlsplit

import config

# --------------------------------------------------------------------------- #
# Logging: console + rotating file under the user data directory
# --------------------------------------------------------------------------- #
# Initialize file logging BEFORE importing third-party packages or services so
# startup timing, CUDA DLL registration and any import-time failure are always
# recorded in logs/sidecar.log (packaged builds have no visible console).
LOG_FORMAT = "%(asctime)s %(levelname)-7s %(name)s: %(message)s"
#: 5 MB x 5 files keeps the last ~25 MB of sidecar history for field support.
LOG_MAX_BYTES = 5 * 1024 * 1024
LOG_BACKUP_COUNT = 5


def _log_level() -> int:
    """Log level from ``TAFSEER_LOG_LEVEL`` (default INFO)."""
    raw = config.env_str("TAFSEER_LOG_LEVEL", "INFO").strip().upper()
    level = logging.getLevelName(raw)
    return level if isinstance(level, int) else logging.INFO


def _setup_logging() -> Path | None:
    """Configure console + rotating file logging; never blocks startup.

    A packaged sidecar has no visible console, so ``logs/sidecar.log`` is the
    only way to diagnose a field failure.  If the log directory or file cannot
    be opened (read-only profile, restrictive permissions) the sidecar still
    starts with console logging only and records why on that console.
    """
    root = logging.getLogger()
    root.setLevel(_log_level())
    formatter = logging.Formatter(LOG_FORMAT)

    if not any(getattr(h, "_tafseer_console", False) for h in root.handlers):
        console = logging.StreamHandler()
        console.setFormatter(formatter)
        console._tafseer_console = True  # type: ignore[attr-defined]
        root.addHandler(console)

    log_file = config.log_dir() / config.LOG_FILE_NAME
    existing_file = next(
        (
            Path(getattr(h, "baseFilename", ""))
            for h in root.handlers
            if isinstance(h, RotatingFileHandler)
            and getattr(h, "_tafseer_file", False)
        ),
        None,
    )
    if existing_file is not None:
        return existing_file

    try:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(
            log_file,
            maxBytes=LOG_MAX_BYTES,
            backupCount=LOG_BACKUP_COUNT,
            encoding="utf-8",
        )
    except OSError as exc:
        root.warning("File logging disabled (%s): %s", log_file, exc)
        return None
    handler.setFormatter(formatter)
    handler._tafseer_file = True  # type: ignore[attr-defined]
    root.addHandler(handler)
    # Prevent full URLs/query strings or Authorization headers from landing in
    # the field-support log file.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    return log_file


_LOG_FILE = _setup_logging()
logger = logging.getLogger("tafseer.main")
if _LOG_FILE is not None:
    logger.info(
        "Logging to %s (level=%s)",
        _LOG_FILE,
        logging.getLevelName(logging.getLogger().level),
    )

try:
    import httpx  # noqa: E402
    from fastapi import FastAPI, HTTPException, Request  # noqa: E402
    from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
    from fastapi.responses import JSONResponse, StreamingResponse  # noqa: E402
    from pydantic import (  # noqa: E402
        BaseModel,
        Field,
        ValidationError,
        field_validator,
        model_validator,
    )
    from starlette.concurrency import run_in_threadpool  # noqa: E402
    from starlette.datastructures import UploadFile as StarletteUploadFile  # noqa: E402

    from services import accel  # noqa: E402
    from services.cancel import JobCancelled  # noqa: E402

    # Register the optional GPU acceleration pack (TAFSEER_CUDA_DIR) before any
    # module can import ctranslate2/faster-whisper, which load the CUDA DLLs.
    accel.activate_runtime_dirs()

    from services import (  # noqa: E402
        analyzer,
        decision,
        quran,
        recitation,
        renderer,
        subtitle_gen,
        transcriber,
    )
    from services import verify as verify_service  # noqa: E402
except Exception:
    logger.exception("Sidecar failed during startup imports")
    raise


# --------------------------------------------------------------------------- #
# Shared schema helpers
# --------------------------------------------------------------------------- #
class TimeRange(BaseModel):
    start: float = Field(ge=0.0, description="Start of the interval in seconds.")
    end: float = Field(gt=0.0, description="End of the interval in seconds.")

    @model_validator(mode="after")
    def _ordered(self) -> TimeRange:
        if self.end <= self.start:
            raise ValueError("'end' must be greater than 'start'.")
        return self


_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})


def _extract_host_without_port(raw_host: str) -> str:
    host = raw_host.strip().lower()
    if not host:
        return ""
    if host.startswith("["):
        end = host.find("]")
        return host[: end + 1] if end != -1 else host
    if host.count(":") == 1:
        return host.split(":", 1)[0]
    return host


def _validate_http_url(url: str, *, loopback_only: bool = False) -> str:
    cleaned = url.strip()
    if not cleaned:
        raise ValueError("URL must not be empty.")
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
        raise ValueError("URL must use http:// or https:// with a valid host.")
    if loopback_only and parsed.hostname.lower() not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("Ollama base URL must point to a loopback host.")
    return cleaned


class ProviderOverride(BaseModel):
    """Optional per-request override of the Settings drawer values."""

    base_url: str | None = Field(
        default=None, description="OpenAI-compatible base URL, e.g. http://localhost:11434/v1"
    )
    api_key: str | None = Field(default=None, description="Bearer token; omit for Ollama.")
    model: str | None = Field(default=None, description="Model id for this call.")
    timeout: float | None = Field(default=None, gt=0, description="Seconds.")

    @field_validator("base_url")
    @classmethod
    def _check_base_url(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        return _validate_http_url(value, loopback_only=False)

    def to_service(self) -> analyzer.ProviderOverride:
        return analyzer.ProviderOverride(
            base_url=self.base_url,
            api_key=self.api_key,
            model=self.model,
            timeout=self.timeout,
        )


class DecisionProvider(BaseModel):
    """Optional per-slot decision-model override (System One tier).

    Absence means "keep today's behavior": the sidecar falls back to the
    deterministic heuristics and the generative model exactly as before.
    """

    mode: Literal["local", "cloud"] | None = Field(
        default=None, description="Informational: where the connection comes from."
    )
    base_url: str | None = Field(
        default=None, description="Service root or OpenAI-compatible URL."
    )
    api_key: str | None = Field(default=None, description="Bearer token; omit for Ollama.")
    model: str | None = Field(default=None, description="Decision model id.")
    endpoint_style: Literal[
        "auto",
        "systemone",
        "decisions",
        "chat_completions",
        # Older settings that named a vendor instead of a wire format.
        "ollama",
        "openrouter",
        "perplexity",
        "runware",
        "typesafe",
    ] | None = Field(
        default=None,
        description=(
            "Wire format: 'systemone', 'decisions', or 'chat_completions'. "
            "'auto' measures it once and remembers the answer; vendor names are legacy aliases."
        ),
    )
    endpoint_url: str | None = Field(
        default=None,
        description="Advanced: full decisions URL that replaces the built-in path.",
    )
    timeout: float | None = Field(default=None, gt=0, description="Seconds.")

    @field_validator("base_url", "endpoint_url")
    @classmethod
    def _check_urls(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        return _validate_http_url(value, loopback_only=False)

    def to_service(self) -> decision.DecisionProviderOverride:
        return decision.DecisionProviderOverride(
            mode=self.mode,
            base_url=self.base_url,
            api_key=self.api_key,
            model=self.model,
            endpoint_style=self.endpoint_style,
            endpoint_url=self.endpoint_url,
            timeout=self.timeout,
        )


# --------------------------------------------------------------------------- #
# 1. GET /health
# --------------------------------------------------------------------------- #
class WhisperStatus(BaseModel):
    model: str
    loaded: bool
    device: str
    compute_type: str


class AccelerationStatus(BaseModel):
    """Additive ``/health.acceleration`` block (GPU vs CPU, and why).

    Defaults keep older callers/tests working even if the block is absent from a
    cached payload; ``reason`` is ``None`` when GPU transcription is ready and
    otherwise one of ``no-nvidia-gpu``, ``cuda-runtime-missing`` or
    ``cuda-runtime-unusable``.
    """

    transcription: Literal["gpu", "cpu"] = "cpu"
    encoding: Literal["gpu", "cpu"] = "cpu"
    gpu_detected: bool = False
    gpu_name: str | None = None
    cuda_runtime: bool = False
    pack_installed: bool = False
    reason: str | None = None
    #: Additive: why hardware encoding is unavailable (``None`` when it works):
    #: ``ffmpeg-missing``, ``encoder-not-compiled``, ``driver-too-old``,
    #: ``no-capable-device``, ``probe-timeout`` or ``probe-failed``. Independent
    #: of the acceleration pack, which powers transcription only.
    encoding_reason: str | None = None
    #: Raw FFmpeg message behind ``encoding_reason`` - diagnostics only.
    encoding_detail: str | None = None


class ModelDetail(BaseModel):
    """One model's capability classification, from provider metadata (additive).

    ``kind`` is proven by provider metadata, never guessed from a bare name
    (AGENTS.md §3). ``evidence`` is a short human-readable description of what
    proved the classification, else ``None``.
    """

    id: str
    kind: Literal["speech", "text", "unknown"]
    evidence: str | None = None


class OllamaProviderStatus(BaseModel):
    detected: bool = False
    url: str | None = None
    models: list[str] = Field(default_factory=list)
    #: Additive: installed decision-capable models (System One tier). Empty on
    #: Ollama builds older than 0.35, which have no ``/v1/systemone`` route.
    decision_models: list[str] = Field(default_factory=list)
    #: Additive: per-model capability classification from ``/api/show`` metadata
    #: (AGENTS.md §3). Sorted by id, one entry per id in ``models``.
    models_detail: list[ModelDetail] = Field(default_factory=list)


class WhisperLocalStatus(BaseModel):
    """Whisper models already downloaded on this machine (additive)."""

    models: list[str] = Field(default_factory=list)


class ProvidersStatus(BaseModel):
    """Detected AI services the app can use without extra setup."""

    ollama: OllamaProviderStatus = Field(default_factory=OllamaProviderStatus)
    #: Additive: locally downloaded faster-whisper models for the STT selector.
    whisper_local: WhisperLocalStatus = Field(default_factory=WhisperLocalStatus)
    #: Additive: System One path on the detected Ollama server, only when the
    #: daemon reports a version that actually serves it.
    decision_endpoint: str | None = None


class HardwareTier(BaseModel):
    """Plain capability tier; product names stay in diagnostics (AGENTS.md §3)."""

    tier: Literal["high", "medium", "low"] = "low"


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"
    version: str
    cuda_available: bool
    nvenc_available: bool
    vram_mb: int
    ffmpeg_available: bool
    ffmpeg_path: str | None = None
    ffprobe_available: bool
    fonts_dir: str
    work_dir: str
    #: Recursive size of ``work_dir`` (temporary WAVs, job .ass files, transcripts).
    disk_cache_bytes: int = 0
    whisper: WhisperStatus
    #: Additive: GPU acceleration state + machine-readable reason for CPU.
    acceleration: AccelerationStatus = Field(default_factory=AccelerationStatus)
    #: Additive: detected local AI services (Ollama) for one-click setup.
    providers: ProvidersStatus = Field(default_factory=ProvidersStatus)
    #: Additive: coarse capability tier used for honest model recommendations.
    hardware: HardwareTier = Field(default_factory=HardwareTier)


# --------------------------------------------------------------------------- #
# 2. POST /extract-and-transcribe
# --------------------------------------------------------------------------- #
class CloudSttConfig(BaseModel):
    base_url: str = Field(description="OpenAI-compatible base URL for /audio/transcriptions.")
    api_key: str | None = None
    model: str = Field(default="whisper-1")
    language: str | None = None

    @field_validator("base_url")
    @classmethod
    def _check_base_url(cls, value: str) -> str:
        return _validate_http_url(value, loopback_only=False)


class TranscribeRequest(BaseModel):
    file_path: str = Field(description="Absolute path to the lecture video/audio.")
    use_local_whisper: bool = Field(
        default=True, description="False routes the WAV to the Cloud STT API."
    )
    initial_prompt: str = Field(
        default="",
        description="Editable Whisper vocabulary hint (Surahs, Arabic/Islamic terms).",
    )
    language: str | None = Field(default=None, description="ISO code; None = auto-detect.")
    glossary: dict[str, str] = Field(
        default_factory=dict,
        description="Thai-Arabic spelling Find & Replace table applied post-transcription.",
    )
    model: str | None = Field(default=None, description="faster-whisper size override.")
    device: Literal["auto", "cuda", "cpu"] = Field(default="auto")
    compute_type: str | None = Field(
        default=None, description="CTranslate2 compute type; 'int8' is the plan default."
    )
    auto_unload: bool | None = Field(
        default=None, description="Unload the local transcription model after Step 1."
    )
    vad_filter: bool = Field(default=True, description="Skip silence with Silero VAD.")
    cloud: CloudSttConfig | None = Field(
        default=None, description="Required when use_local_whisper is false."
    )
    #: Optional Step-1 enrichment (additive; older clients omit it and get the
    #: plain transcript). The analysis provider is the same one used in Step 2.
    analysis_provider: ProviderOverride | None = None
    #: Optional analysis-slot decision model; absent = today's windowed LLM audit.
    decision_provider: DecisionProvider | None = None
    #: Cloud model used only for the isolated Arabic recitation pass. Empty
    #: means "same as the primary speech model".
    arabic_model: str | None = None
    detect_arabic: bool = Field(
        default=True, description="Audit the transcript for Arabic recitation spans."
    )
    group_sentences: bool = Field(
        default=True, description="Group Thai segments into sentences for Step 3."
    )

    @field_validator("file_path")
    @classmethod
    def _non_empty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("'file_path' must not be empty.")
        return value


class TranscriptWord(BaseModel):
    text: str
    start: float
    end: float


class TranscriptSegment(BaseModel):
    id: int
    start: float
    end: float
    text: str
    language: str | None = None
    #: Additive Step-1 enrichment (older clients ignore these).
    sentence_id: int | None = None
    source: str | None = None
    reference: str | None = None
    confidence: float | None = None
    original_text: str | None = None
    translation: str | None = None
    words: list[TranscriptWord] | None = None


class TranscribeResponse(BaseModel):
    transcript_id: str
    status: Literal["completed"] = "completed"
    duration: float
    language: str | None = None
    language_probability: float | None = None
    segments: list[TranscriptSegment]
    audio_path: str
    model: str
    device: str
    compute_type: str
    vram_unloaded: bool
    #: Downsampled peak envelope (0..1, adaptive up to 48k points) for the
    #: Step-2 waveform. Older sidecars return a shorter envelope.
    waveform_peaks: list[float] = Field(default_factory=list)


# --------------------------------------------------------------------------- #
# 3. POST /discover-clips
# --------------------------------------------------------------------------- #
class ClipExemplar(BaseModel):
    """A clip the editor kept (or passed on) during a previous re-roll."""

    start: float = Field(ge=0.0)
    end: float = Field(gt=0.0)
    title: str = Field(default="", max_length=160)
    text: str = Field(
        default="", max_length=2000, description="Transcript excerpt, optional."
    )


class DiscoverRequest(BaseModel):
    transcript_id: str = Field(description="Id returned by /extract-and-transcribe.")
    base_prompt: str = Field(default="", description="Editable Base System Prompt.")
    session_guide: str = Field(default="", description="Optional session topic guide.")
    refinement_note: str = Field(
        default="", description="Re-roll instruction, e.g. 'shorter 60s reminders'."
    )
    excluded_ranges: list[TimeRange] = Field(
        default_factory=list,
        description="Approved clips locked out of the next re-roll.",
    )
    language: str = Field(default="th", description="Language for titles/rationales.")
    provider: ProviderOverride | None = None
    #: Additive re-roll feedback: approved/excluded clips already in the project.
    approved_exemplars: list[ClipExemplar] = Field(
        default_factory=list,
        description="Approved clips the next re-roll should imitate (text excerpts).",
    )
    rejected_exemplars: list[ClipExemplar] = Field(
        default_factory=list,
        description="Trashed clips the next re-roll should avoid (text excerpts).",
    )


class ClipProposal(BaseModel):
    """One LLM proposal; rejects NaN/Infinity so the JSON reply stays valid."""

    start: float = Field(ge=0.0, allow_inf_nan=False)
    end: float = Field(gt=0.0, allow_inf_nan=False)
    title: str
    rationale: str

    @model_validator(mode="after")
    def _ordered(self) -> ClipProposal:
        if self.end <= self.start:
            raise ValueError("'end' must be greater than 'start'.")
        return self


class DiscoverResponse(BaseModel):
    clips: list[ClipProposal]
    model: str
    excluded_ranges_applied: int


# --------------------------------------------------------------------------- #
# 4. POST /verify-arabic
# --------------------------------------------------------------------------- #
class VerifyLine(BaseModel):
    """One line of an additive batched verification request."""

    arabic_text: str = Field(description="One Arabic subtitle line to proofread.")
    context_thai: str = Field(default="", description="Surrounding Thai explanation.")
    cue_id: str | None = Field(
        default=None, description="Opaque renderer id, echoed back unchanged."
    )

    @field_validator("arabic_text")
    @classmethod
    def _non_empty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("'arabic_text' must not be empty.")
        return value


class VerifyArabicRequest(BaseModel):
    arabic_text: str = Field(
        default="",
        description="One Arabic subtitle line. Omit when the additive 'lines' batch is used.",
    )
    context_thai: str = Field(default="", description="Surrounding Thai explanation.")
    #: Additive batch shape (<= 64 lines), used by "Check all Arabic".
    lines: list[VerifyLine] | None = Field(default=None, max_length=64)
    provider: ProviderOverride | None = None
    decision_provider: DecisionProvider | None = None

    @model_validator(mode="after")
    def _one_shape(self) -> VerifyArabicRequest:
        if self.lines is not None:
            if not self.lines:
                raise ValueError("'lines' must not be empty.")
            if self.arabic_text.strip():
                raise ValueError("Send either 'arabic_text' or 'lines', not both.")
            return self
        if not self.arabic_text.strip():
            raise ValueError("'arabic_text' must not be empty.")
        return self


class VerifyArabicLineResult(BaseModel):
    cue_id: str | None = None
    verified_text: str
    correction_applied: bool
    notes: str = ""
    #: ``quran`` (corpus exact), ``triage`` (fast check passed), ``proofread``.
    source: str = "proofread"
    reference: str | None = None
    confidence: float | None = None


class VerifyArabicResponse(BaseModel):
    verified_text: str = ""
    correction_applied: bool = False
    notes: str = ""
    model: str
    #: Additive provenance for the single-line shape.
    source: str = "proofread"
    reference: str | None = None
    confidence: float | None = None
    #: Additive per-line results for a batched request.
    lines: list[VerifyArabicLineResult] | None = None


# --------------------------------------------------------------------------- #
# 5. POST /fonts/import
# --------------------------------------------------------------------------- #
class FontImportRequest(BaseModel):
    font_paths: list[str] = Field(
        default_factory=list, description="Absolute .ttf/.otf paths already on disk."
    )

    @field_validator("font_paths")
    @classmethod
    def _non_empty(cls, value: list[str]) -> list[str]:
        if not value:
            raise ValueError("Provide at least one font path or upload files.")
        return value


class FontInfo(BaseModel):
    family: str
    style: str
    path: str
    format: str


class FontImportResponse(BaseModel):
    imported_fonts: list[str] = Field(description="Font family names now available.")
    fonts: list[FontInfo]
    fonts_dir: str


# --------------------------------------------------------------------------- #
# 6. POST /render-batch
# --------------------------------------------------------------------------- #
class SubtitleCue(BaseModel):
    start: float = Field(ge=0.0, description="Cue start (clip-relative by default).")
    end: float = Field(gt=0.0, description="Cue end (clip-relative by default).")
    arabic: str = Field(default="", description="Arabic/Quranic line (RTL).")
    thai: str = Field(default="", description="Thai translation line.")

    @model_validator(mode="after")
    def _ordered(self) -> SubtitleCue:
        if self.end <= self.start:
            raise ValueError("Cue 'end' must be greater than 'start'.")
        return self


#: ``subtitle_gen.ass_color`` understands ``#RRGGBB`` and ``&HAABBGGRR``; a
#: corrupted settings backup used to reach it unchecked and raise a bare 500.
_ASS_COLOR_RE = re.compile(r"^(?:#[0-9a-fA-F]{6}|&H[0-9a-fA-F]{8})$")


class StyleSpec(BaseModel):
    """Per-style overrides for the generated .ass (Settings -> Fonts tab)."""

    font: str | None = None
    size: int | None = Field(default=None, ge=8, le=200)
    color: str | None = Field(default=None, description="#RRGGBB or &HAABBGGRR")
    outline: float | None = Field(default=None, ge=0, le=20)
    shadow: float | None = Field(default=None, ge=0, le=20)
    outline_color: str | None = Field(
        default=None, description="Per-style OutlineColour (#RRGGBB or &HAABBGGRR)."
    )
    box_opacity: float | None = Field(
        default=None,
        ge=0,
        le=1,
        description="Background box opacity 0..1; 0 keeps BorderStyle 1 (outline only).",
    )
    line_height_pad: float | None = Field(
        default=None,
        ge=1,
        description=(
            "Harakat line-height padding (>=1, clamped to 3). ASS has no "
            "line-height field, so the extra leading shifts MarginV upwards."
        ),
    )
    margin_v: int | None = Field(default=None, ge=0, le=1000)
    margin_l: int | None = Field(default=None, ge=0, le=1000)
    margin_r: int | None = Field(default=None, ge=0, le=1000)
    bold: bool | None = None

    @field_validator("color", "outline_color")
    @classmethod
    def _valid_color(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not _ASS_COLOR_RE.match(cleaned):
            raise ValueError(
                f"Unsupported colour '{value}'. Use '#RRGGBB' or '&HAABBGGRR'."
            )
        return cleaned


class SubtitleStyles(BaseModel):
    arabic: StyleSpec = Field(default_factory=StyleSpec)
    thai: StyleSpec = Field(default_factory=StyleSpec)


class RenderInsert(BaseModel):
    """Visual insert footage (image or video) overlaid over the clip."""

    path: str = Field(description="Absolute path to the image or video insert.")
    kind: Literal["image", "video"]
    start: float = Field(ge=0.0, description="Clip-relative start in seconds.")
    end: float = Field(gt=0.0, description="Clip-relative end in seconds.")
    source_start: float = Field(
        default=0.0, ge=0.0, description="Front-trim offset into video inserts (seconds)."
    )
    x: float = Field(default=0.0, ge=0.0, le=1.0)
    y: float = Field(default=0.0, ge=0.0, le=1.0)
    width: float = Field(default=1.0, gt=0.0, le=1.0)
    height: float = Field(default=1.0, gt=0.0, le=1.0)
    fit: Literal["cover", "blur-fill", "contain"] = Field(default="cover")
    muted: bool = Field(default=True)
    fade: float = Field(default=0.0, ge=0.0, le=2.0)

    @field_validator("path")
    @classmethod
    def _non_empty_path(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Insert 'path' must not be empty.")
        return value

    @model_validator(mode="after")
    def _ordered(self) -> RenderInsert:
        if self.end <= self.start:
            raise ValueError("Insert 'end' must be greater than 'start'.")
        return self


class RenderClip(BaseModel):
    start: float = Field(ge=0.0, description="Clip start in the source video (seconds).")
    end: float = Field(gt=0.0, description="Clip end in the source video (seconds).")
    subtitles: list[SubtitleCue] = Field(default_factory=list)
    inserts: list[RenderInsert] = Field(default_factory=list, max_length=64)
    title: str = Field(default="clip", description="Used by the filename template.")
    output_path: str | None = Field(
        default=None, description="Absolute path or filename inside output_dir."
    )

    @model_validator(mode="after")
    def _ordered(self) -> RenderClip:
        if self.end <= self.start:
            raise ValueError("Clip 'end' must be greater than 'start'.")
        if self.end - self.start < 0.5:
            raise ValueError("Clips shorter than 0.5s are not rendered.")
        return self


class RenderBatchRequest(BaseModel):
    project_name: str = Field(default="tafseer")
    source_path: str | None = Field(
        default=None,
        description="Absolute path to the source video; falls back to the transcript record.",
    )
    transcript_id: str | None = Field(
        default=None, description="Alternative to source_path for a stored transcript."
    )
    clips: list[RenderClip] = Field(min_length=1, max_length=200)
    resolution: Literal["1080x1920", "1920x1080"] = Field(default="1080x1920")
    framing: Literal["blur-fill", "center-crop"] = Field(default="blur-fill")
    use_nvenc: bool = Field(default=True, description="NVENC first, libx264 fallback.")
    export_srt: bool = Field(default=False, description="Also write .srt next to the MP4.")
    output_dir: str | None = Field(default=None)
    filename_template: str = Field(default="{LectureName}_Clip{01}_{Title}.mp4")
    subtitle_timebase: Literal["clip", "source"] = Field(
        default="clip",
        description="'clip' = cue times relative to clip start, 'source' = absolute.",
    )
    styles: SubtitleStyles = Field(default_factory=SubtitleStyles)


# --------------------------------------------------------------------------- #
# Transcript store (bounded memory cache + durable JSON on disk)
# --------------------------------------------------------------------------- #
@dataclass(slots=True)
class TranscriptRecord:
    transcript_id: str
    source_path: str
    duration: float
    language: str | None
    segments: list[transcriber.Segment]
    created_at: float
    waveform_peaks: list[float] = field(default_factory=list)


_TRANSCRIPTS: dict[str, TranscriptRecord] = {}
_TRANSCRIPT_LIMIT = 8

#: Transcripts are small (a 3 h lecture's adaptive peak envelope is a few
#: hundred KB) and they are what lets a resumed `.tafseer` project re-run Step 2
#: after a sidecar restart, so they are persisted under
#: ``work_dir()/transcripts`` and never pruned.
_TRANSCRIPT_SCHEMA = 1
_TRANSCRIPT_ID_RE = re.compile(r"^[0-9a-fA-F]{32}$")


def _transcript_file(transcript_id: str) -> Path | None:
    """Path of the durable transcript JSON, or None for an invalid id."""
    if not _TRANSCRIPT_ID_RE.fullmatch(transcript_id):
        return None
    try:
        directory = config.work_dir() / "transcripts"
        directory.mkdir(parents=True, exist_ok=True)
    except OSError as exc:  # pragma: no cover - read-only work dir
        logger.warning("Transcript cache directory unavailable: %s", exc)
        return None
    return directory / f"{transcript_id}.json"


def _remember_transcript(record: TranscriptRecord) -> None:
    """Insert into the bounded memory cache, evicting the oldest entry."""
    _TRANSCRIPTS[record.transcript_id] = record
    while len(_TRANSCRIPTS) > _TRANSCRIPT_LIMIT:
        oldest = min(_TRANSCRIPTS.values(), key=lambda item: item.created_at)
        _TRANSCRIPTS.pop(oldest.transcript_id, None)


def _persist_transcript(record: TranscriptRecord) -> None:
    """Write the transcript JSON atomically; failures never fail the request."""
    target = _transcript_file(record.transcript_id)
    if target is None:
        return
    payload = {
        "schema": _TRANSCRIPT_SCHEMA,
        "transcript_id": record.transcript_id,
        "source_path": record.source_path,
        "duration": record.duration,
        "language": record.language,
        "created_at": record.created_at,
        "waveform_peaks": record.waveform_peaks,
        "segments": [
            {
                "id": segment.id,
                "start": segment.start,
                "end": segment.end,
                "text": segment.text,
                "language": segment.language,
                "sentence_id": segment.sentence_id,
                "source": segment.source,
                "reference": segment.reference,
                "confidence": segment.confidence,
                "original_text": segment.original_text,
                "translation": segment.translation,
                **(
                    {
                        "words": [
                            {"text": word.text, "start": word.start, "end": word.end}
                            for word in segment.words
                        ]
                    }
                    if segment.words
                    else {}
                ),
            }
            for segment in record.segments
        ],
    }
    temporary = target.with_name(target.name + ".tmp")
    try:
        temporary.write_text(
            json.dumps(payload, ensure_ascii=False), encoding="utf-8"
        )
        temporary.replace(target)
    except OSError as exc:
        logger.warning(
            "Could not persist transcript %s: %s", record.transcript_id, exc
        )
        try:
            temporary.unlink(missing_ok=True)
        except OSError:  # pragma: no cover - best effort
            pass


def _coerce_peaks(value: Any, *, limit: int = transcriber.WAVEFORM_PEAK_COUNT) -> list[float]:
    """Validate a waveform envelope read from disk: finite floats in ``0..1``."""
    if not isinstance(value, (list, tuple)):
        return []
    peaks: list[float] = []
    for item in value[:limit]:
        try:
            sample = float(item)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(sample):
            continue
        peaks.append(min(1.0, max(0.0, round(sample, 4))))
    return peaks


def _load_transcript(transcript_id: str) -> TranscriptRecord | None:
    """Read a persisted transcript; corrupt/missing files fall back to 404."""
    target = _transcript_file(transcript_id)
    if target is None or not target.is_file():
        return None
    try:
        payload = json.loads(target.read_text(encoding="utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("transcript cache is not a JSON object")
        segments = [
            transcriber.Segment(
                id=int(item["id"]),
                start=float(item["start"]),
                end=float(item["end"]),
                text=str(item["text"]),
                language=item.get("language"),
                sentence_id=item.get("sentence_id"),
                source=item.get("source"),
                reference=item.get("reference"),
                confidence=item.get("confidence"),
                original_text=item.get("original_text"),
                translation=item.get("translation"),
                words=transcriber._normalize_segment_words(
                    item.get("words"),
                    seg_start=float(item["start"]),
                    seg_end=float(item["end"]),
                ),
            )
            for item in payload.get("segments") or []
        ]
        return TranscriptRecord(
            transcript_id=transcript_id,
            source_path=str(payload.get("source_path") or ""),
            duration=float(payload.get("duration") or 0.0),
            language=payload.get("language"),
            segments=segments,
            created_at=float(payload.get("created_at") or target.stat().st_mtime),
            waveform_peaks=_coerce_peaks(payload.get("waveform_peaks")),
        )
    except (OSError, ValueError, TypeError, KeyError) as exc:
        logger.warning("Ignoring unreadable transcript cache %s: %s", target, exc)
        return None


def _store_transcript(record: TranscriptRecord) -> None:
    _remember_transcript(record)
    _persist_transcript(record)


def _get_transcript(transcript_id: str) -> TranscriptRecord:
    record = _TRANSCRIPTS.get(transcript_id)
    if record is None:
        # The memory cache is bounded (and empty after a sidecar restart), so a
        # resumed project falls back to the durable copy before 404ing.
        record = _load_transcript(transcript_id)
        if record is not None:
            _remember_transcript(record)
            logger.info("Loaded transcript %s from the disk cache", transcript_id)
    if record is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"Unknown transcript_id '{transcript_id}'. Re-run "
                "/extract-and-transcribe first."
            ),
        )
    return record


# --------------------------------------------------------------------------- #
# Disk cache reporting & startup pruning
# --------------------------------------------------------------------------- #
#: Startup prune: generated job folders (only ``.ass`` files - rendered MP4s
#: live in the user's output folder) and extracted WAVs are regenerable, while
#: ``work_dir()/transcripts`` backs Step-2 resume and is never pruned.
_JOB_TTL_SECONDS = 24 * 60 * 60
_AUDIO_TTL_SECONDS = 7 * 24 * 60 * 60

#: ``disk_cache_bytes`` walks the whole work dir; the UI polls /health every
#: 15 s, so cache the total for ~5 s (same idea as the NVENC probe).
_disk_cache: tuple[float, int] | None = None
_disk_cache_lock = threading.Lock()
_DISK_CACHE_TTL = 5.0
#: In-flight WAV paths currently being extracted/transcribed; never pruned.
_active_wav_lock = threading.Lock()
_active_wav_paths: set[Path] = set()
_TRANSCRIPT_TTL_SECONDS = 30 * 24 * 60 * 60
_FONT_UPLOAD_TTL_SECONDS = 60 * 60


def _mark_wav_active(path: Path) -> None:
    with _active_wav_lock:
        _active_wav_paths.add(path.resolve())


def _unmark_wav_active(path: Path) -> None:
    with _active_wav_lock:
        _active_wav_paths.discard(path.resolve())


def _is_wav_active(path: Path) -> bool:
    with _active_wav_lock:
        return path.resolve() in _active_wav_paths


def _directory_size(root: Path) -> int:
    """Recursive byte size of ``root``; unreadable entries are ignored."""
    total = 0
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def _disk_cache_bytes() -> int:
    global _disk_cache
    now = time.monotonic()
    with _disk_cache_lock:
        if _disk_cache is not None and now - _disk_cache[0] < _DISK_CACHE_TTL:
            return _disk_cache[1]
    try:
        total = _directory_size(config.work_dir())
    except OSError:  # pragma: no cover - /health must never fail on cache I/O
        total = 0
    with _disk_cache_lock:
        _disk_cache = (time.monotonic(), total)
    return total


def _prune_work_dir() -> None:
    """Delete stale job folders (>24 h), font staging (>1 h), and extracted WAVs (>7 d).

    Runs on startup and after renders; must never block or fail startup and
    never deletes WAVs currently held by an active transcription job.
    """
    global _disk_cache
    now = time.time()
    removed_jobs = 0
    removed_wavs = 0

    try:
        jobs_dir = config.work_dir() / "jobs"
        if jobs_dir.is_dir():
            for child in jobs_dir.iterdir():
                try:
                    if (
                        child.is_dir()
                        and now - child.stat().st_mtime > _JOB_TTL_SECONDS
                    ):
                        shutil.rmtree(child, ignore_errors=True)
                        removed_jobs += 1
                except OSError:
                    continue
    except OSError as exc:  # pragma: no cover - read-only work dir
        logger.warning("Could not prune the job cache: %s", exc)

    try:
        uploads_dir = config.work_dir() / "font_uploads"
        if uploads_dir.is_dir():
            for child in uploads_dir.iterdir():
                try:
                    if now - child.stat().st_mtime > _FONT_UPLOAD_TTL_SECONDS:
                        if child.is_dir():
                            shutil.rmtree(child, ignore_errors=True)
                        else:
                            child.unlink(missing_ok=True)
                except OSError:
                    continue
    except OSError as exc:  # pragma: no cover - read-only work dir
        logger.warning("Could not prune font upload staging: %s", exc)

    try:
        audio_dir = config.work_dir() / "audio"
        if audio_dir.is_dir():
            for child in audio_dir.iterdir():
                try:
                    if (
                        child.is_file()
                        and not _is_wav_active(child)
                        and now - child.stat().st_mtime > _AUDIO_TTL_SECONDS
                    ):
                        child.unlink(missing_ok=True)
                        removed_wavs += 1
                except OSError:
                    continue
    except OSError as exc:  # pragma: no cover - read-only work dir
        logger.warning("Could not prune the audio cache: %s", exc)

    try:
        transcripts_dir = config.work_dir() / "transcripts"
        if transcripts_dir.is_dir():
            for child in transcripts_dir.iterdir():
                try:
                    if (
                        child.is_file()
                        and now - child.stat().st_mtime > _TRANSCRIPT_TTL_SECONDS
                    ):
                        child.unlink(missing_ok=True)
                except OSError:
                    continue
    except OSError as exc:  # pragma: no cover - read-only work dir
        logger.warning("Could not prune transcript cache: %s", exc)

    # 5 GB hard ceiling quota: evict oldest inactive audio WAVs until below 4 GB.
    try:
        total_bytes = 0
        wav_files: list[tuple[float, Path]] = []
        audio_dir = config.work_dir() / "audio"
        if audio_dir.is_dir():
            for child in audio_dir.iterdir():
                if child.is_file():
                    try:
                        st = child.stat()
                        total_bytes += st.st_size
                        if not _is_wav_active(child):
                            wav_files.append((st.st_mtime, child))
                    except OSError:
                        continue
        # Also count jobs dir.
        jobs_dir = config.work_dir() / "jobs"
        if jobs_dir.is_dir():
            for child in jobs_dir.rglob("*"):
                if child.is_file():
                    try:
                        total_bytes += child.stat().st_size
                    except OSError:
                        continue
        limit_bytes = 5 * 1024 * 1024 * 1024
        target_bytes = 4 * 1024 * 1024 * 1024
        if total_bytes > limit_bytes:
            wav_files.sort()  # oldest first
            for _mtime, path in wav_files:
                if total_bytes <= target_bytes:
                    break
                if _is_wav_active(path):
                    continue
                try:
                    size = path.stat().st_size
                    path.unlink(missing_ok=True)
                    total_bytes -= size
                    removed_wavs += 1
                except OSError:
                    continue
    except Exception:  # pragma: no cover
        logger.exception("Quota pruning failed; continuing")

    with _disk_cache_lock:
        _disk_cache = None
    if removed_jobs or removed_wavs:
        logger.info(
            "Pruned cache: %d stale job folder(s) and %d extracted WAV(s)",
            removed_jobs,
            removed_wavs,
        )


# --------------------------------------------------------------------------- #
# App
# --------------------------------------------------------------------------- #
def _shutdown_cleanup() -> tuple[int, bool]:
    """Kill in-flight FFmpeg encodes/extractions and release GPU memory when Tauri stops us."""
    terminated = renderer.terminate_active_processes() + transcriber.terminate_active_processes()
    unloaded = transcriber.get_transcriber().unload()
    logger.info(
        "Shutdown cleanup: %d FFmpeg process(es) terminated, whisper unloaded=%s",
        terminated,
        unloaded,
    )
    return terminated, unloaded


#: Port emitted inside ``_lifespan`` once uvicorn finishes startup (None under TestClient).
_BOUND_PORT: int | None = None


@asynccontextmanager
async def _lifespan(_: FastAPI) -> AsyncIterator[None]:
    logger.info(
        "Sidecar paths: fonts_dir=%s work_dir=%s log_file=%s frozen=%s",
        config.fonts_dir(),
        config.work_dir(),
        _LOG_FILE or "console-only",
        config.is_frozen(),
    )
    try:
        await run_in_threadpool(_prune_work_dir)
    except Exception:  # noqa: BLE001 - cache pruning must never block startup
        logger.exception("Cache prune failed; continuing startup")

    async def _periodic_prune_task() -> None:
        while True:
            await asyncio.sleep(3600)
            try:
                await run_in_threadpool(_prune_work_dir)
            except Exception:  # noqa: BLE001
                logger.exception("Periodic cache prune failed")

    prune_task = asyncio.create_task(_periodic_prune_task())
    if _BOUND_PORT is not None:
        # Unbuffered handshake emitted once FastAPI lifespan is up and uvicorn is bound.
        sys.stdout.write(f"TAFSEER_SIDECAR_READY:port={_BOUND_PORT}\n")
        sys.stdout.flush()
    try:
        yield
    finally:
        prune_task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await prune_task
        await run_in_threadpool(_shutdown_cleanup)
        await decision.close_http_client()
        await analyzer.close_http_client()


#: Production packaged builds trust only the WebView origin (``tauri.localhost``);
#: dev/E2E runs additionally allow Vite (:1420) and preview (:4173).
ALLOWED_ORIGINS = (
    [
        "http://tauri.localhost",
        "https://tauri.localhost",
    ]
    if config.is_frozen()
    else [
        "http://localhost:1420",
        "http://127.0.0.1:1420",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ]
)

app = FastAPI(
    title=config.APP_NAME,
    version=config.APP_VERSION,
    description="Local sidecar for Tafseer Clipper. Binds to 127.0.0.1 only.",
    lifespan=_lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


@app.middleware("http")
async def _security_middleware(request: Request, call_next: Callable[[Request], Awaitable[Any]]):
    host = _extract_host_without_port(request.headers.get("host", ""))
    allowed_hosts = _LOOPBACK_HOSTS if config.is_frozen() else (_LOOPBACK_HOSTS | {"testserver"})
    if host not in allowed_hosts:
        return JSONResponse(status_code=403, content={"detail": "Forbidden host header."})

    expected_token = os.environ.get("TAFSEER_AUTH_TOKEN", "").strip()
    if expected_token and request.method != "OPTIONS":
        supplied = request.headers.get("x-tafseer-token", "")
        if not hmac.compare_digest(supplied, expected_token):
            return JSONResponse(status_code=401, content={"detail": "Unauthorized."})

    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(transcriber.TranscriptionError)
async def _transcription_error(_: Request, exc: transcriber.TranscriptionError):
    return JSONResponse(status_code=503, content={"detail": str(exc)})


@app.exception_handler(analyzer.LLMError)
async def _llm_error(_: Request, exc: analyzer.LLMError):
    return JSONResponse(status_code=502, content={"detail": str(exc)})


@app.exception_handler(renderer.RenderError)
async def _render_error(_: Request, exc: renderer.RenderError):
    return JSONResponse(status_code=500, content={"detail": str(exc)})


# --------------------------------------------------------------------------- #
# 1. GET /health
# --------------------------------------------------------------------------- #
_hardware_cache: tuple[float, dict] | None = None
_hardware_lock = threading.Lock()
_HARDWARE_TTL = 5.0


def _hardware_snapshot() -> dict:
    global _hardware_cache
    now = time.monotonic()
    with _hardware_lock:
        if _hardware_cache and now - _hardware_cache[0] < _HARDWARE_TTL:
            return _hardware_cache[1]
    snapshot = transcriber.describe_environment()
    snapshot["nvenc_available"] = renderer.nvenc_available()
    with _hardware_lock:
        _hardware_cache = (now, snapshot)
    return snapshot


# --------------------------------------------------------------------------- #
#    Detected providers + capability tier (additive /health fields)
# --------------------------------------------------------------------------- #
OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434"
#: A cold daemon (first ``/api/tags`` after idle scans the model store) can take
#: longer than the old 0.5 s budget, which reported a running Ollama as missing.
OLLAMA_PROBE_TIMEOUT_SECONDS = 2.0
OLLAMA_PROBE_TTL_SECONDS = 30.0
#: A *negative* result is cached only briefly: after the user starts
#: ``ollama serve`` the next poll (or "Check again") has to see it, instead of
#: repeating "not found" for the full TTL.
OLLAMA_MISS_TTL_SECONDS = 5.0

#: Substrings of well-known embedding-only model families. They cannot answer a
#: chat request, so listing them next to chat models invited a 400 on verify.
#: Deliberately conservative: only unambiguous embedding names.
_OLLAMA_NON_CHAT_MARKERS = ("embed", "all-minilm", "bge-", "mxbai-")

#: Decision-capable ("System One") model families. Names are matched
#: case-insensitively; the Settings picker uses the same table server-side.
_DECISION_MODEL_PATTERN = re.compile(
    r"jev|decider|tev|laya|kev|nimble|strands-decider|systemone|system-one",
    re.IGNORECASE,
)

#: Conservative speech/transcription name hints used only as a last-resort
#: classification, and only when the provider actually emits capability metadata
#: (a bare name is never trusted; AGENTS.md §3).
_SPEECH_NAME_PATTERN = re.compile(
    r"whisper|transcri|asr|\bstt\b|speech", re.IGNORECASE
)

#: Per-model ``/api/show`` calls inside the Ollama probe; slightly larger than the
#: daemon scan so a cold first load of a model does not time out.
OLLAMA_API_SHOW_TIMEOUT_SECONDS = OLLAMA_PROBE_TIMEOUT_SECONDS + 1.0

_ollama_cache: tuple[float, str, OllamaProviderStatus] | None = None
_ollama_lock = threading.Lock()
_ollama_caches: dict[str, tuple[float, OllamaProviderStatus]] = {}
_ollama_version_cache: tuple[float, str, str | None] | None = None
#: Cache `/api/show` capability probes by `(root, model, digest)` so repeat
#: `/health` refreshes skip HTTP round trips for unchanged Ollama models.
_ollama_show_cache: dict[tuple[str, str, str], ModelDetail] = {}
_OLLAMA_CACHE_MAX_ROOTS = 8


def _ollama_root_url(base_url: str | None) -> str:
    """Normalise the configured ``.../v1`` chat URL to Ollama's HTTP root.

    The probe talks to the native ``/api/tags`` route, so a trailing OpenAI-
    compatibility path (``/v1``) has to be dropped. Any other custom URL is kept
    as-is, which lets the probe follow a non-default ``OLLAMA_HOST``/port.
    """
    raw = (base_url or "").strip() or OLLAMA_DEFAULT_URL
    cleaned = raw.rstrip("/")
    if cleaned.endswith("/v1"):
        cleaned = cleaned[: -len("/v1")]
    return cleaned or OLLAMA_DEFAULT_URL


def _is_chat_capable_model(name: str) -> bool:
    lowered = name.lower()
    return not any(marker in lowered for marker in _OLLAMA_NON_CHAT_MARKERS)


def _is_decision_model(name: str) -> bool:
    return bool(_DECISION_MODEL_PATTERN.search(name))


def _probe_ollama_version(root: str, *, force: bool = False) -> str | None:
    """Ollama's reported version, cached like the provider scan.

    ``/v1/systemone`` only exists from 0.35 on, so the health block must never
    assume decision support without this probe.
    """
    global _ollama_version_cache
    now = time.monotonic()
    with _ollama_lock:
        if (
            not force
            and _ollama_version_cache is not None
            and _ollama_version_cache[1] == root
            and now - _ollama_version_cache[0] < OLLAMA_PROBE_TTL_SECONDS
        ):
            return _ollama_version_cache[2]
    version: str | None = None
    try:
        response = httpx.get(
            f"{root}/api/version", timeout=OLLAMA_PROBE_TIMEOUT_SECONDS
        )
        if response.status_code == 200:
            payload = response.json()
            raw = payload.get("version") if isinstance(payload, dict) else None
            if isinstance(raw, str) and raw.strip():
                version = raw.strip()
    except Exception:  # noqa: BLE001 - detection must never fail /health
        version = None
    with _ollama_lock:
        _ollama_version_cache = (now, root, version)
    return version


def _ollama_model_detail(
    model: str, root: str, client: httpx.Client | None = None
) -> ModelDetail:
    """Classify one Ollama model via its native ``/api/show`` metadata.

    Runs inside the cached probe path so repeated ``/health`` calls do not
    re-fetch. ``chat``/``completion`` capabilities prove text chat; an
    embedding-only model is not text-chat and is reported ``unknown`` (so it can
    be hidden); anything unreadable degrades to ``unknown``. Detection must never
    fail ``/health`` (AGENTS.md §3).
    """
    owned_client: httpx.Client | None = None
    http = client
    if http is None:
        owned_client = httpx.Client(timeout=OLLAMA_API_SHOW_TIMEOUT_SECONDS)
        http = owned_client
    try:
        # Ollama's documented form is POST /api/show {"model": ...}. Older
        # servers also accept GET with ?name=/?model=, so fall back only on
        # HTTP method/status rejection (not timeouts or connection errors).
        response = http.post(
            f"{root}/api/show",
            json={"model": model},
            timeout=OLLAMA_API_SHOW_TIMEOUT_SECONDS,
        )
        if response.status_code in {400, 404, 405}:
            response = http.get(
                f"{root}/api/show",
                params={"name": model},
                timeout=OLLAMA_API_SHOW_TIMEOUT_SECONDS,
            )
        if response.status_code in {400, 404, 405}:
            response = http.get(
                f"{root}/api/show",
                params={"model": model},
                timeout=OLLAMA_API_SHOW_TIMEOUT_SECONDS,
            )
        if response.status_code != 200:
            return ModelDetail(id=model, kind="unknown", evidence="probe failed")
        payload = response.json()
    except Exception:  # noqa: BLE001 - detection must never fail /health
        return ModelDetail(id=model, kind="unknown", evidence="probe failed")
    finally:
        if owned_client is not None:
            owned_client.close()
    capabilities = payload.get("capabilities") if isinstance(payload, dict) else None
    if isinstance(capabilities, list):
        caps = {str(item).lower() for item in capabilities}
        if "chat" in caps or "completion" in caps:
            return ModelDetail(id=model, kind="text", evidence="capabilities=chat/completion")
        if "embedding" in caps:
            return ModelDetail(id=model, kind="unknown", evidence="capabilities=embedding")
    # vision-only, missing, or unreadable capabilities -> unknown.
    return ModelDetail(id=model, kind="unknown")


def _probe_ollama(
    base_url: str | None = None, *, force: bool = False
) -> OllamaProviderStatus:
    """Detect a local Ollama instance and list its chat-capable models.

    ``base_url`` comes from Settings (``ollama.baseUrl``); ``force`` bypasses the
    short-lived cache so the "Check again" button can pick up a daemon the user
    just started.
    """
    global _ollama_cache
    root = _ollama_root_url(base_url)
    now = time.monotonic()
    with _ollama_lock:
        cached_entry = None if force else _ollama_caches.get(root)
        if cached_entry is not None:
            ttl = (
                OLLAMA_PROBE_TTL_SECONDS
                if cached_entry[1].detected
                else OLLAMA_MISS_TTL_SECONDS
            )
            if now - cached_entry[0] < ttl:
                return cached_entry[1]

    status = OllamaProviderStatus(detected=False, url=root, models=[])
    try:
        with httpx.Client(timeout=OLLAMA_PROBE_TIMEOUT_SECONDS) as client:
            response = client.get(
                f"{root}/api/tags", timeout=OLLAMA_PROBE_TIMEOUT_SECONDS
            )
            if response.status_code == 200:
                payload = response.json()
                entries = payload.get("models") if isinstance(payload, dict) else None
                digests: dict[str, str] = {}
                if isinstance(entries, list):
                    for entry in entries:
                        if not isinstance(entry, dict):
                            continue
                        name = entry.get("name")
                        if isinstance(name, str) and name and _is_chat_capable_model(name):
                            digests[name] = str(entry.get("digest") or "")
                model_names = sorted(digests)
                details_by_name: dict[str, ModelDetail] = {}
                uncached: list[tuple[str, str]] = []
                with _ollama_lock:
                    for name in model_names:
                        digest = digests[name]
                        cached = (
                            None
                            if force
                            else _ollama_show_cache.get((root, name, digest))
                        )
                        if cached is not None:
                            details_by_name[name] = cached
                        else:
                            uncached.append((name, digest))
                if uncached:
                    if len(uncached) > 1:
                        with ThreadPoolExecutor(max_workers=min(4, len(uncached))) as pool:
                            fetched = list(
                                pool.map(
                                    lambda item: _ollama_model_detail(item[0], root, client),
                                    uncached,
                                )
                            )
                    else:
                        fetched = [_ollama_model_detail(uncached[0][0], root, client)]
                    with _ollama_lock:
                        for (name, digest), detail in zip(uncached, fetched):
                            details_by_name[name] = detail
                            if detail.evidence != "probe failed":
                                _ollama_show_cache[(root, name, digest)] = detail
                status = OllamaProviderStatus(
                    detected=True,
                    url=root,
                    models=model_names,
                    decision_models=sorted(
                        {name for name in model_names if _is_decision_model(name)}
                    ),
                    models_detail=[details_by_name[name] for name in model_names],
                )
    except Exception:  # noqa: BLE001 - detection must never fail /health
        pass

    done_at = time.monotonic()
    with _ollama_lock:
        if len(_ollama_caches) >= _OLLAMA_CACHE_MAX_ROOTS and root not in _ollama_caches:
            oldest_root = min(_ollama_caches, key=lambda key: _ollama_caches[key][0])
            _ollama_caches.pop(oldest_root, None)
        _ollama_caches[root] = (done_at, status)
        _ollama_cache = (done_at, root, status)
    return status


_total_ram_gb_cache: int | None = None


def _total_ram_gb() -> int:
    """Total physical RAM in GiB; falls back to 0 when it cannot be read."""
    global _total_ram_gb_cache
    if _total_ram_gb_cache is not None:
        return _total_ram_gb_cache
    value = 0
    try:
        if os.name == "nt":
            import ctypes

            class _MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = _MemoryStatusEx()
            status.dwLength = ctypes.sizeof(_MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                value = int(status.ullTotalPhys // (1024**3))
        else:
            with open("/proc/meminfo", "r", encoding="utf-8") as handle:
                for line in handle:
                    if line.startswith("MemTotal:"):
                        value = int(int(line.split()[1]) // (1024**2))
                        break
    except Exception:  # noqa: BLE001
        value = 0
    _total_ram_gb_cache = value
    return value


def _hardware_tier(vram_mb: int) -> HardwareTier:
    """Coarse capability tier for honest local-model recommendations."""
    ram_gb = _total_ram_gb()
    if vram_mb >= 12_000 or ram_gb >= 32:
        return HardwareTier(tier="high")
    if vram_mb >= 6_000 or ram_gb >= 16:
        return HardwareTier(tier="medium")
    return HardwareTier(tier="low")


@app.get("/health", response_model=HealthResponse, summary="Sidecar readiness & hardware")
async def health(
    refresh: bool = False,
    ollama_base_url: str | None = None,
) -> HealthResponse:
    """Sidecar readiness, hardware, and detected local services.

    ``ollama_base_url`` lets the renderer pass the address saved in Settings, so
    a non-default ``OLLAMA_HOST``/port is detected too. ``refresh=1`` bypasses
    the short-lived provider caches (used by the "Check again" buttons after the
    user starts a service); both parameters are optional and every older caller
    keeps the previous behaviour.
    """
    global _whisper_cache, _hardware_cache, _ollama_cache, _ollama_version_cache
    if ollama_base_url is not None and ollama_base_url.strip():
        try:
            ollama_base_url = _validate_http_url(ollama_base_url, loopback_only=True)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    if refresh:
        with _whisper_lock:
            _whisper_cache = None
        with _hardware_lock:
            _hardware_cache = None
        with _ollama_lock:
            _ollama_cache = None
            _ollama_caches.clear()
            _ollama_version_cache = None
            _ollama_show_cache.clear()
        accel.clear_cache()
        renderer.clear_capability_cache()
    snapshot, disk_cache_bytes, acceleration, ollama, whisper_local = await asyncio.gather(
        run_in_threadpool(_hardware_snapshot),
        run_in_threadpool(_disk_cache_bytes),
        run_in_threadpool(accel.acceleration_report),
        run_in_threadpool(_probe_ollama, ollama_base_url, force=refresh),
        run_in_threadpool(_probe_whisper_cache),
    )
    decision_endpoint: str | None = None
    if ollama.detected and ollama.url:
        version = await run_in_threadpool(
            _probe_ollama_version, ollama.url, force=refresh
        )
        if decision.supports_systemone(version):
            decision_endpoint = ollama.url.rstrip("/") + decision.SYSTEMONE_PATH
    if decision_endpoint is None and ollama.decision_models:
        ollama = ollama.model_copy(update={"decision_models": []})
    ffmpeg = config.ffmpeg_path()
    return HealthResponse(
        version=config.APP_VERSION,
        cuda_available=bool(snapshot["cuda_available"]),
        nvenc_available=bool(snapshot["nvenc_available"]),
        vram_mb=int(snapshot["vram_mb"]),
        ffmpeg_available=bool(ffmpeg),
        ffmpeg_path=ffmpeg,
        ffprobe_available=bool(config.ffprobe_path()),
        fonts_dir=str(config.fonts_dir()),
        work_dir=str(config.work_dir()),
        disk_cache_bytes=disk_cache_bytes,
        whisper=WhisperStatus(
            model=str(snapshot["whisper_model"]),
            loaded=bool(snapshot["whisper_loaded"]),
            device=str(snapshot["whisper_device"]),
            compute_type=str(snapshot["whisper_compute_type"]),
        ),
        acceleration=AccelerationStatus.model_validate(acceleration),
        providers=ProvidersStatus(
            ollama=ollama,
            whisper_local=whisper_local,
            decision_endpoint=decision_endpoint,
        ),
        hardware=_hardware_tier(int(snapshot["vram_mb"])),
    )


# --------------------------------------------------------------------------- #
# Local Whisper model cache scan (additive /health.providers.whisper_local)
# --------------------------------------------------------------------------- #
_whisper_cache: tuple[float, WhisperLocalStatus] | None = None
_whisper_lock = threading.Lock()
_WHISPER_CACHE_TTL_SECONDS = 30.0


def _huggingface_hub_cache() -> Path:
    """The huggingface_hub download cache faster-whisper pulls models into.

    Mirrors huggingface_hub's own resolution order without importing it:
    ``HF_HUB_CACHE`` → ``HUGGINGFACE_HUB_CACHE`` → ``$HF_HOME/hub`` →
    ``~/.cache/huggingface/hub``.
    """
    for var in ("HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"):
        raw = os.environ.get(var)
        if raw:
            return Path(raw)
    home = os.environ.get("HF_HOME")
    if home:
        return Path(home) / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def _scan_whisper_cache() -> WhisperLocalStatus:
    """List faster-whisper models already downloaded locally.

    A model counts as available only when at least one snapshot directory with
    real content exists, so a cancelled download never shows up as a usable
    choice. Only Whisper-family repos are listed (the shared HF cache also
    holds unrelated models). Canonical ``Systran/faster-whisper-*`` repos are
    reported by their size name (``large-v3``); any other repo keeps its full
    id.
    """
    root = _huggingface_hub_cache()
    names: set[str] = set()
    try:
        for entry in root.glob("models--*--*"):
            snapshots = entry / "snapshots"
            if not snapshots.is_dir():
                continue
            populated = any(
                snapshot.is_dir() and any(snapshot.iterdir()) for snapshot in snapshots.iterdir()
            )
            if not populated:
                continue
            repo_id = entry.name.removeprefix("models--").replace("--", "/")
            if "whisper" not in repo_id.lower():
                continue
            if repo_id.startswith("Systran/faster-whisper-"):
                names.add(repo_id.removeprefix("Systran/faster-whisper-"))
            else:
                names.add(repo_id)
    except OSError:
        pass
    return WhisperLocalStatus(models=sorted(names))


def _probe_whisper_cache() -> WhisperLocalStatus:
    global _whisper_cache
    now = time.monotonic()
    with _whisper_lock:
        if _whisper_cache is not None and now - _whisper_cache[0] < _WHISPER_CACHE_TTL_SECONDS:
            return _whisper_cache[1]
    status = _scan_whisper_cache()
    with _whisper_lock:
        _whisper_cache = (now, status)
    return status


# --------------------------------------------------------------------------- #
# 7. POST /list-models
# --------------------------------------------------------------------------- #
class ListModelRequest(BaseModel):
    """One OpenAI-compatible service to enumerate models from."""

    base_url: str = Field(description="OpenAI-compatible base URL, e.g. https://api.openai.com/v1")
    api_key: str | None = Field(default=None, description="Bearer token; omit for local servers.")
    timeout: float | None = Field(default=None, gt=0, description="Seconds.")
    #: Additive: rank decision-capable ids first; never hide other models.
    filter: Literal["decision"] | None = None
    #: Additive: live System One probe of this model (Settings "Test").
    probe_model: str | None = None
    #: Additive: wire-format hint (auto measures it once and remembers it).
    endpoint_style: Literal[
        "auto",
        "systemone",
        "decisions",
        "chat_completions",
        "ollama",
        "openrouter",
        "perplexity",
        "runware",
        "typesafe",
    ] | None = None
    #: Additive: full decisions URL that replaces the built-in path.
    endpoint_url: str | None = None

    @field_validator("base_url")
    @classmethod
    def _non_empty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("'base_url' must not be empty.")
        return _validate_http_url(value, loopback_only=False)

    @field_validator("endpoint_url")
    @classmethod
    def _check_endpoint_url(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        return _validate_http_url(value, loopback_only=False)


class ModelProbeResult(BaseModel):
    ok: bool
    model: str
    detail: str = ""
    confidence: float | None = None
    #: Additive: the wire format that actually answered (Settings remembers it).
    format: str | None = None


class ListModelResponse(BaseModel):
    models: list[str] = Field(default_factory=list)
    #: Additive: present only when the request asked for a live probe.
    probe: ModelProbeResult | None = None
    #: Additive: per-model capability classification from the provider; sorted by
    #: id, one entry per id in ``models`` (AGENTS.md §3).
    models_detail: list[ModelDetail] = Field(default_factory=list)


def _extract_model_ids(payload: Any) -> list[str]:
    """Read ids from OpenAI-style ``{"data": [...]}`` or a bare JSON array."""
    entries: Any = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(entries, list):
        return []
    names: list[str] = []
    for entry in entries:
        if isinstance(entry, dict):
            name = entry.get("id") or entry.get("name")
        else:
            name = entry
        if isinstance(name, str) and name.strip():
            names.append(name.strip())
    return sorted(set(names))


def _payload_emits_metadata(payload: Any) -> bool:
    """True when the provider's reply carries any capability-metadata keys."""
    keys = ("architecture", "supported_endpoints", "capabilities")
    if isinstance(payload, dict):
        if any(key in payload for key in keys):
            return True
        entries = payload.get("data")
        if isinstance(entries, list):
            for entry in entries:
                if isinstance(entry, dict) and any(key in entry for key in keys):
                    return True
    return False


def _classify_model_entry(
    mid: str, entry: dict, allow_name_hint: bool
) -> ModelDetail:
    """Classify one raw ``/models`` entry into a :class:`ModelDetail`."""
    architecture = entry.get("architecture")
    if isinstance(architecture, dict):
        raw_in = architecture.get("input_modalities")
        raw_out = architecture.get("output_modalities")
        in_mods = (
            {str(item).strip().lower() for item in raw_in if isinstance(item, str)}
            if isinstance(raw_in, list)
            else set()
        )
        out_mods = (
            {str(item).strip().lower() for item in raw_out if isinstance(item, str)}
            if isinstance(raw_out, list)
            else set()
        )
        audio_only = bool(in_mods) and in_mods <= {"audio"}
        if audio_only:
            return ModelDetail(id=mid, kind="speech", evidence="input_modalities=Audio")
        if "text" in out_mods:
            return ModelDetail(id=mid, kind="text", evidence="output_modalities=Text")

    endpoints = entry.get("supported_endpoints")
    if isinstance(endpoints, list):
        flat = [str(item) for item in endpoints]
        if any("audio_transcriptions" in item for item in flat):
            return ModelDetail(
                id=mid, kind="speech", evidence="supported_endpoints=audio_transcriptions"
            )
        if any("chat/completions" in item for item in flat):
            return ModelDetail(
                id=mid, kind="text", evidence="supported_endpoints=chat/completions"
            )

    capabilities = entry.get("capabilities")
    if isinstance(capabilities, list):
        caps = {str(item).lower() for item in capabilities}
        if "chat" in caps or "completion" in caps:
            return ModelDetail(id=mid, kind="text", evidence="capabilities=chat/completion")
        if "embedding" in caps:
            return ModelDetail(id=mid, kind="unknown", evidence="capabilities=embedding")

    # Conservative last-resort speech hint, only when the provider emits
    # capability metadata at all; a bare name is never trusted (AGENTS.md §3).
    if allow_name_hint and _SPEECH_NAME_PATTERN.search(mid):
        return ModelDetail(id=mid, kind="speech", evidence="name_hint=speech")

    return ModelDetail(id=mid, kind="unknown")


def _extract_model_details(payload: Any) -> list[ModelDetail]:
    """Classify raw provider ``/models`` entries into additive capability records.

    One ``ModelDetail`` per id, sorted by id to match ``models``. A provider that
    sends no capability metadata at all (e.g. a plain OpenAI ``/models``) yields
    ``kind="unknown"`` for every entry -- never guessed from a bare name
    (AGENTS.md §3).
    """
    entries: Any = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(entries, list):
        return []
    allow_name_hint = _payload_emits_metadata(payload)
    details: dict[str, ModelDetail] = {}
    for entry in entries:
        if isinstance(entry, str):
            key = entry.strip()
            if key:
                details[key] = ModelDetail(id=key, kind="unknown")
            continue
        if not isinstance(entry, dict):
            continue
        name = entry.get("id") or entry.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        key = name.strip()
        details[key] = _classify_model_entry(key, entry, allow_name_hint)
    return sorted(details.values(), key=lambda detail: detail.id)


@app.post(
    "/list-models",
    response_model=ListModelResponse,
    summary="List models offered by an OpenAI-compatible service",
)
async def list_models(body: ListModelRequest) -> ListModelResponse:
    """Model discovery for the Settings selectors.

    The frontend never talks to providers directly (AGENTS.md §3), so the
    sidecar performs the ``GET {base_url}/models`` call with the saved key and
    answers with a flat id list. Failures surface as a friendly 502, never the
    provider's raw error body.
    """

    def work() -> tuple[list[str], Any]:
        base_url = body.base_url.strip().rstrip("/")
        headers = {"Authorization": f"Bearer {body.api_key}"} if body.api_key else {}
        try:
            response = httpx.get(
                f"{base_url}/models",
                headers=headers,
                timeout=body.timeout or 10.0,
            )
        except Exception as exc:  # noqa: BLE001 - surfaced as a friendly 502
            raise HTTPException(
                status_code=502,
                detail=(
                    "Could not reach the AI service to list its models. "
                    "Check the server address and your connection."
                ),
            ) from exc
        if response.status_code != 200:
            raise HTTPException(
                status_code=502,
                detail=(
                    "The AI service refused the model list request "
                    f"(HTTP {response.status_code}). Check the server address and API key."
                ),
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise HTTPException(
                status_code=502,
                detail="The AI service returned an unexpected model list format.",
            ) from exc
        return _extract_model_ids(payload), payload

    models, raw_payload = await run_in_threadpool(work)
    if body.filter == "decision":
        # A name heuristic must never hide a model: a new decision family will
        # not match today's pattern. Rank the familiar ones first, keep them all.
        models = sorted(models, key=lambda name: (not _is_decision_model(name), name))

    details = _extract_model_details(raw_payload)

    probe: ModelProbeResult | None = None
    if body.probe_model:
        config = decision.merge_decision_provider(
            decision.DecisionProviderOverride(
                base_url=body.base_url,
                api_key=body.api_key,
                model=body.probe_model,
                endpoint_style=body.endpoint_style,
                endpoint_url=body.endpoint_url,
                timeout=body.timeout,
            )
        )
        if config is None:
            probe = ModelProbeResult(
                ok=False,
                model=body.probe_model,
                detail="Choose a decision model first.",
            )
        else:
            try:
                fmt, answer = await decision.probe(config)
                probe = ModelProbeResult(
                    ok=True,
                    model=body.probe_model,
                    detail=f"Answered with confidence {answer.confidence:.2f}.",
                    confidence=answer.confidence,
                    format=fmt,
                )
            except decision.DecisionError as exc:
                probe = ModelProbeResult(
                    ok=False, model=body.probe_model, detail=str(exc)
                )

    return ListModelResponse(
        models=models,
        probe=probe,
        models_detail=details,
    )


# --------------------------------------------------------------------------- #
# 2. POST /extract-and-transcribe
# --------------------------------------------------------------------------- #
_T = TypeVar("_T")

#: How often the disconnect watcher polls an in-flight long job.
DISCONNECT_POLL_SECONDS = 0.5
#: Keepalive interval on SSE streams for Step 1 and Step 2 so clients can tell
#: an active long job apart from a dead sidecar.
SSE_KEEPALIVE_SECONDS = 10.0


def _wants_sse(request: Request) -> bool:
    accept = (request.headers.get("accept") or "").lower()
    return "text/event-stream" in accept


def _http_error_from_exception(exc: BaseException) -> tuple[int, str]:
    if isinstance(exc, HTTPException):
        detail = (
            exc.detail
            if isinstance(exc.detail, str)
            else json.dumps(exc.detail, ensure_ascii=False)
        )
        return exc.status_code, detail
    if isinstance(exc, transcriber.TranscriptionError):
        return 503, str(exc)
    if isinstance(exc, (analyzer.LLMError, decision.DecisionError)):
        return 502, str(exc)
    return 500, str(exc) or exc.__class__.__name__


def _stream_async_job(
    request: Request,
    *,
    stage: str,
    label: str,
    runner: Callable[
        [threading.Event, Callable[[str, float, str, int | None, int | None], None]],
        Awaitable[BaseModel],
    ],
    on_cancel: Callable[[], None] | None = None,
) -> StreamingResponse:
    """Run an async endpoint workflow while streaming SSE progress and keepalives."""
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()
    cancel_event = threading.Event()
    last_emit = {"progress": 0.0}
    cleanup_done = {"ran": False}

    def run_cancel_cleanup() -> None:
        if on_cancel is None or cleanup_done["ran"]:
            return
        cleanup_done["ran"] = True
        on_cancel()

    def emit(
        event_stage: str,
        progress: float,
        event_label: str,
        done: int | None = None,
        total: int | None = None,
    ) -> None:
        raw_progress = float(progress)

        def _enqueue() -> None:
            clamped = raw_progress
            if not math.isfinite(clamped):
                clamped = last_emit["progress"]
            clamped = min(1.0, max(last_emit["progress"], clamped))
            last_emit["progress"] = clamped
            payload: dict[str, Any] = {
                "stage": event_stage,
                "progress": round(clamped, 4),
                "label": event_label,
            }
            if done is not None:
                payload["done"] = done
            if total is not None:
                payload["total"] = total
            queue.put_nowait(("progress", payload))

        if threading.current_thread() is threading.main_thread():
            try:
                if asyncio.get_running_loop() is loop:
                    _enqueue()
                    return
            except RuntimeError:
                pass
        with contextlib.suppress(RuntimeError):
            loop.call_soon_threadsafe(_enqueue)

    async def driver() -> None:
        async def _work() -> BaseModel:
            return await runner(cancel_event, emit)

        async def _watch_disconnect(target: asyncio.Task[BaseModel]) -> None:
            while not target.done():
                if await request.is_disconnected():
                    cancel_event.set()
                    target.cancel()
                    return
                await asyncio.sleep(DISCONNECT_POLL_SECONDS)

        work_task = asyncio.create_task(_work())
        watcher = asyncio.create_task(_watch_disconnect(work_task))
        try:
            model_result = await work_task
            await queue.put(("done", model_result.model_dump()))
        except JobCancelled:
            run_cancel_cleanup()
            await queue.put(("cancelled", None))
        except asyncio.CancelledError:
            if cancel_event.is_set():
                run_cancel_cleanup()
                await queue.put(("cancelled", None))
            else:
                await queue.put(("error", {"status": 500, "detail": "Request aborted."}))
        except Exception as exc:
            if cancel_event.is_set():
                run_cancel_cleanup()
                await queue.put(("cancelled", None))
            else:
                status_code, detail = _http_error_from_exception(exc)
                if status_code >= 500:
                    logger.exception("SSE job failed (%s)", request.url.path)
                await queue.put(("error", {"status": status_code, "detail": detail}))
        finally:
            watcher.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await watcher
            if not work_task.done():
                work_task.cancel()
                with contextlib.suppress(BaseException):
                    await work_task

    async def event_stream() -> AsyncIterator[str]:
        driver_task = asyncio.create_task(driver())
        finished_cleanly = False
        yield _sse("start", {"stage": stage, "progress": 0.0, "label": label})
        try:
            while True:
                if await request.is_disconnected():
                    cancel_event.set()
                    break
                try:
                    kind, payload = await asyncio.wait_for(
                        queue.get(), timeout=SSE_KEEPALIVE_SECONDS
                    )
                except TimeoutError:
                    if await request.is_disconnected():
                        cancel_event.set()
                        break
                    yield ": keepalive\n\n"
                    continue
                if kind == "progress":
                    yield _sse("progress", payload)
                elif kind == "done":
                    finished_cleanly = True
                    yield _sse("done", payload)
                    break
                elif kind == "error":
                    finished_cleanly = True
                    yield _sse("error", payload)
                    break
                elif kind == "cancelled":
                    break
        finally:
            if not finished_cleanly:
                cancel_event.set()
            if not driver_task.done():
                driver_task.cancel()
            with contextlib.suppress(BaseException):
                await driver_task
            if not finished_cleanly:
                with contextlib.suppress(Exception):
                    run_cancel_cleanup()

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


async def _run_until_disconnected(
    request: Request,
    factory: Callable[[threading.Event], Awaitable[_T]],
) -> _T:
    """Run ``factory(cancel_event)`` and abort it when the client disconnects.

    The fixed REST surface has no cancel route (AGENTS.md §3), so cancellation
    rides on the HTTP disconnect: a watcher races the work and, on
    disconnection, sets the shared ``threading.Event`` (the services check it
    at their natural boundaries) and cancels the asyncio task (aborting
    in-flight provider HTTP calls).
    """
    cancel_event = threading.Event()

    async def work() -> _T:
        return await factory(cancel_event)

    async def watch() -> None:
        while True:
            if await request.is_disconnected():
                cancel_event.set()
                work_task.cancel()
                return
            if work_task.done():
                return
            await asyncio.sleep(DISCONNECT_POLL_SECONDS)

    work_task = asyncio.create_task(work())
    watcher = asyncio.create_task(watch())
    try:
        return await work_task
    except JobCancelled:
        logger.info("Client disconnected; %s cancelled at a service boundary.", request.url.path)
        raise HTTPException(status_code=499, detail="Client disconnected; job cancelled.")
    except asyncio.CancelledError:
        if cancel_event.is_set():
            # Our own watcher cancelled the work because the client left; no
            # response can be delivered either way.
            logger.info("Client disconnected; %s cancelled.", request.url.path)
            raise HTTPException(status_code=499, detail="Client disconnected; job cancelled.")
        raise  # server shutdown: propagate the real cancellation
    finally:
        watcher.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await watcher
        if not work_task.done():
            work_task.cancel()
            with contextlib.suppress(BaseException):
                await work_task


def _apply_phase_b_corpus_short_circuit(
    segments: list[transcriber.Segment],
) -> tuple[list[transcriber.Segment], set[int]]:
    """Canonicalize first-pass Arabic segments against the offline Qur'an corpus.

    Mixed Thai+Arabic segments are split into separate sequential Thai and ``ar``
    segments so downstream subtitle cue builders preserve both tracks cleanly.
    Runs inside ``run_in_threadpool`` so corpus matching never blocks the loop.
    """
    updated: list[transcriber.Segment] = []
    resolved_segments: list[transcriber.Segment] = []
    changed = False

    for segment in segments:
        text = str(segment.text or "")
        if not re.search(r"[\u0600-\u06FF]", text):
            updated.append(segment)
            continue
        span = quran.match_span(text)
        if span is None or span.tier != "auto":
            updated.append(segment)
            continue
        changed = True
        translation = str(span.candidate_thai or "").strip() or None
        if recitation.has_thai_outside(text, span):
            leading, canonical, trailing = recitation.split_mixed_slice(text, span)
            pieces = recitation.split_mixed_segment(
                segment,
                span,
                leading_text=leading,
                canonical_text=canonical,
                trailing_text=trailing,
                source="quran",
                reference=span.reference,
                confidence=span.score_orthographic,
                original_text=text,
                translation=translation,
            )
            for piece in pieces:
                updated.append(piece)
                if piece.language == "ar":
                    resolved_segments.append(piece)
        else:
            segment.text = recitation.replace_slice(text, span)
            segment.language = "ar"
            segment.source = "quran"
            segment.reference = span.reference
            segment.confidence = span.score_orthographic
            segment.translation = translation
            segment.original_text = text
            segment.words = None
            updated.append(segment)
            resolved_segments.append(segment)

    if changed:
        for index, seg in enumerate(updated):
            seg.id = index
    resolved_ids = {int(seg.id) for seg in resolved_segments}
    return updated, resolved_ids


def _trim_spans_around_resolved(
    spans: list[dict[str, Any]],
    resolved_segments: list[transcriber.Segment],
) -> list[dict[str, Any]]:
    """Subtract intervals already canonicalized by Phase B without dropping neighbors."""
    if not resolved_segments:
        return spans
    blocked = sorted((seg.start, seg.end) for seg in resolved_segments)
    filtered: list[dict[str, Any]] = []
    for span in spans:
        span_start = float(span.get("start") or 0.0)
        span_end = float(span.get("end") or 0.0)
        if span_end - span_start < 0.25:
            continue
        intervals = [(span_start, span_end)]
        for b_start, b_end in blocked:
            next_intervals: list[tuple[float, float]] = []
            for a_start, a_end in intervals:
                if min(a_end, b_end) - max(a_start, b_start) <= 0.15:
                    next_intervals.append((a_start, a_end))
                    continue
                if a_start < b_start - 0.15:
                    next_intervals.append((a_start, min(a_end, b_start)))
                if a_end > b_end + 0.15:
                    next_intervals.append((max(a_start, b_end), a_end))
            intervals = next_intervals
        for sub_start, sub_end in intervals:
            if sub_end - sub_start >= 0.25:
                filtered.append({**span, "start": sub_start, "end": sub_end})
    return filtered


def _engine_for(body: TranscribeRequest) -> transcriber.WhisperTranscriber:
    """Return the warm singleton, replacing it only when the config differs."""
    return transcriber.get_transcriber(body.model, body.device, body.compute_type)


def _decision_provider(
    override: DecisionProvider | None,
) -> decision.DecisionProviderConfig | None:
    """Resolve the optional System One slot; ``None`` keeps today's behavior."""
    try:
        return decision.merge_decision_provider(
            override.to_service() if override is not None else None
        )
    except decision.DecisionError as exc:
        logger.warning("Ignoring an invalid decision-model configuration: %s", exc)
        return None


async def _release_local_model(engine: transcriber.WhisperTranscriber) -> bool:
    """Unload the warm Whisper model even if the client disconnects mid-request."""
    task = asyncio.ensure_future(run_in_threadpool(engine.unload))
    return await asyncio.shield(task)


@app.post(
    "/extract-and-transcribe",
    response_model=TranscribeResponse,
    summary="Extract 16kHz WAV, transcribe (local int8 CUDA / cloud), apply glossary",
)
async def extract_and_transcribe(body: TranscribeRequest, request: Request) -> Any:
    source = Path(body.file_path)
    if not source.is_file():
        raise HTTPException(status_code=400, detail=f"File not found: {source}")
    if not body.use_local_whisper and body.cloud is None:
        raise HTTPException(
            status_code=400,
            detail="'cloud' configuration is required when use_local_whisper is false.",
        )

    wav_path = config.work_dir() / "audio" / f"{uuid.uuid4().hex}.wav"
    auto_unload = (
        config.whisper_auto_unload_default()
        if body.auto_unload is None
        else body.auto_unload
    )
    transcript_stored = False

    def cleanup_wav() -> None:
        if not transcript_stored:
            with contextlib.suppress(OSError):
                wav_path.unlink(missing_ok=True)

    async def execute(
        cancel_event: threading.Event,
        emit: Callable[[str, float, str, int | None, int | None], None] | None = None,
    ) -> TranscribeResponse:
        nonlocal transcript_stored

        def report(
            stage: str,
            progress: float,
            label: str,
            done: int | None = None,
            total: int | None = None,
        ) -> None:
            if emit is not None:
                emit(stage, progress, label, done, total)

        report("extracting", 0.04, "Extracting audio track…")
        _mark_wav_active(wav_path)
        engine: transcriber.WhisperTranscriber | None = None
        engine_leased = False
        result: transcriber.TranscriptionResult | None = None
        try:
            try:
                if "cancel_event" in inspect.signature(transcriber.extract_audio).parameters:
                    await run_in_threadpool(
                        transcriber.extract_audio, source, wav_path, cancel_event=cancel_event
                    )
                else:
                    await run_in_threadpool(transcriber.extract_audio, source, wav_path)

                report("waveform", 0.14, "Building waveform preview…")
                waveform_peaks = await run_in_threadpool(
                    transcriber.compute_waveform_peaks, wav_path
                )

                report("transcribing", 0.18, "Transcribing speech…")

                def _stt_progress(ratio: float, label: str) -> None:
                    report("transcribing", 0.18 + 0.56 * min(1.0, max(0.0, ratio)), label)

                if body.use_local_whisper:
                    engine = _engine_for(body)
                    transcriber.acquire_transcriber_lease(engine)
                    engine_leased = True
                    # 3.0 - defer the unload until every enrichment pass (including the
                    # isolated Arabic recitation spans that reuse this warm model) is
                    # done.  Unloading here would only force an immediate reload.
                    transcribe_kwargs: dict[str, Any] = {
                        "initial_prompt": body.initial_prompt or transcriber.RECITATION_INTRO_PROMPT,
                        "language": body.language,
                        "vad_filter": body.vad_filter,
                        "glossary": body.glossary,
                        "auto_unload": False,
                        "cancel_event": cancel_event,
                    }
                    if "on_progress" in inspect.signature(engine.transcribe).parameters:
                        transcribe_kwargs["on_progress"] = _stt_progress
                    result = await run_in_threadpool(
                        engine.transcribe,
                        wav_path,
                        **transcribe_kwargs,
                    )
                else:
                    assert body.cloud is not None
                    cloud_kwargs: dict[str, Any] = {
                        "base_url": body.cloud.base_url,
                        "api_key": body.cloud.api_key,
                        "model": body.cloud.model,
                        "language": body.cloud.language or body.language,
                        "prompt": body.initial_prompt or transcriber.RECITATION_INTRO_PROMPT,
                        "glossary": body.glossary,
                        "cancel_event": cancel_event,
                    }
                    if "on_progress" in inspect.signature(transcriber.transcribe_cloud).parameters:
                        cloud_kwargs["on_progress"] = _stt_progress
                    result = await transcriber.transcribe_cloud(wav_path, **cloud_kwargs)

                # Step-1 enrichment: Arabic recitation recovery + sentence groups.
                # Everything is inside the same request; a provider/decision failure
                # simply leaves the plain transcript in place.
                decision_provider = _decision_provider(body.decision_provider)
                provider = None
                if body.analysis_provider is not None:
                    try:
                        provider = analyzer.merge_provider(
                            "reasoning", body.analysis_provider.to_service()
                        )
                    except analyzer.LLMError as exc:
                        logger.warning("Step-1 AI enrichment skipped: %s", exc)

                resolved_ids: set[int] = set()
                if body.detect_arabic:
                    report("corpus_check", 0.76, "Matching Qur'an passages…")
                    # Phase B (offline): canonicalize first-pass Arabic segments that
                    # already match the Qur'an corpus without requiring an LLM.
                    result.segments, resolved_ids = await run_in_threadpool(
                        _apply_phase_b_corpus_short_circuit, result.segments
                    )

                if body.detect_arabic and (provider is not None or decision_provider is not None):
                    report("arabic_audit", 0.80, "Checking Arabic recitation spans…")
                    audit_input = [
                        {
                            "id": segment.id,
                            "start": segment.start,
                            "end": segment.end,
                            "text": segment.text,
                            "language": segment.language,
                        }
                        for segment in result.segments
                        if int(segment.id) not in resolved_ids
                    ]
                    try:
                        if decision_provider is not None:
                            spans = await analyzer.audit_arabic_decision(
                                segments=audit_input,
                                provider=decision_provider,
                                escalator=provider,
                                cancel_event=cancel_event,
                            )
                        else:
                            spans = await analyzer.audit_arabic(
                                segments=audit_input,
                                provider=provider,
                                cancel_event=cancel_event,
                            )
                    except analyzer.LLMError as exc:
                        logger.warning("Arabic audit failed; keeping the plain transcript: %s", exc)
                        spans = []
                    # Trim spans against segments already resolved in Phase B so only
                    # un-canonicalized sub-intervals go to isolated audio re-transcription.
                    if resolved_ids and spans:
                        resolved_segments = [
                            segment for segment in result.segments if int(segment.id) in resolved_ids
                        ]
                        spans = _trim_spans_around_resolved(spans, resolved_segments)

                    if spans:
                        report(
                            "arabic_recover",
                            0.86,
                            f"Recovering Arabic recitation ({len(spans)})…",
                        )

                        async def transcribe_span(
                            path: Path,
                        ) -> transcriber.TranscriptionResult:
                            if body.use_local_whisper:
                                span_engine = engine if engine is not None else _engine_for(body)
                                return await run_in_threadpool(
                                    span_engine.transcribe,
                                    path,
                                    initial_prompt="",
                                    language="ar",
                                    vad_filter=True,
                                    glossary=None,
                                    auto_unload=False,
                                    cancel_event=cancel_event,
                                )
                            if body.cloud is None:
                                raise RuntimeError("Cloud STT config disappeared.")
                            model = body.arabic_model or body.cloud.model
                            try:
                                return await transcriber.transcribe_cloud(
                                    path,
                                    base_url=body.cloud.base_url,
                                    api_key=body.cloud.api_key,
                                    model=model,
                                    language="ar",
                                    prompt=None,
                                    glossary=None,
                                    cancel_event=cancel_event,
                                )
                            except transcriber.TranscriptionError as exc:
                                if body.arabic_model and body.arabic_model != body.cloud.model and (
                                    "HTTP 400" in str(exc) or "HTTP 404" in str(exc) or "400" in str(exc) or "404" in str(exc)
                                ):
                                    logger.warning(
                                        "Arabic STT model '%s' unavailable (%s); retrying with '%s'.",
                                        body.arabic_model,
                                        exc,
                                        body.cloud.model,
                                    )
                                    return await transcriber.transcribe_cloud(
                                        path,
                                        base_url=body.cloud.base_url,
                                        api_key=body.cloud.api_key,
                                        model=body.cloud.model,
                                        language="ar",
                                        prompt=None,
                                        glossary=None,
                                        cancel_event=cancel_event,
                                    )
                                raise

                        logger.info(
                            "Arabic audit found %d candidate recitation span(s).", len(spans)
                        )
                        result.segments = await recitation.recover_arabic(
                            wav_path=wav_path,
                            segments=result.segments,
                            spans=spans,
                            transcribe_span=transcribe_span,
                            cancel_event=cancel_event,
                        )

                if body.group_sentences:
                    report("grouping", 0.93, "Grouping subtitle sentences…")
                    thai_segments = [
                        {
                            "id": segment.id,
                            "start": segment.start,
                            "end": segment.end,
                            "text": segment.text,
                        }
                        for segment in result.segments
                        if segment.language != "ar" and segment.text.strip()
                    ]
                    sentence_map: dict[int, int] = {}
                    if provider is not None or decision_provider is not None:
                        try:
                            sentence_map = await analyzer.group_sentences_with_decision(
                                segments=thai_segments,
                                provider=provider,
                                decision_provider=decision_provider,
                                cancel_event=cancel_event,
                            )
                        except analyzer.LLMError as exc:
                            logger.warning(
                                "Sentence grouping failed; using deterministic heuristic: %s",
                                exc,
                            )
                            sentence_map = {}
                    if not sentence_map and thai_segments:
                        # Offline editing or failed model grouping: deterministic
                        # pause/punctuation grouping still gives Step 3 real boundaries.
                        starts, _ = analyzer.group_sentences_heuristic(thai_segments)
                        sentence_map = analyzer.rebuild_sentence_map(thai_segments, starts)
                    if sentence_map:
                        for segment in result.segments:
                            if segment.id in sentence_map:
                                segment.sentence_id = sentence_map[segment.id]
            finally:
                _unmark_wav_active(wav_path)
                if engine is not None and engine_leased:
                    try:
                        unloaded = await run_in_threadpool(
                            transcriber.release_transcriber_lease,
                            engine,
                            unload=auto_unload,
                        )
                        if result is not None:
                            result.vram_unloaded = unloaded
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001 - unload must not fail Step 1
                        logger.warning("Could not unload the transcription model: %s", exc)

            assert result is not None
            transcript_id = uuid.uuid4().hex
            await run_in_threadpool(
                _store_transcript,
                TranscriptRecord(
                    transcript_id=transcript_id,
                    source_path=str(source),
                    duration=result.duration,
                    language=result.language,
                    segments=result.segments,
                    created_at=time.time(),
                    waveform_peaks=waveform_peaks,
                ),
            )
            transcript_stored = True
        finally:
            if not transcript_stored:
                cleanup_wav()

        return TranscribeResponse(
            transcript_id=transcript_id,
            duration=round(result.duration, 3),
            language=result.language,
            language_probability=result.language_probability,
            segments=[
                TranscriptSegment(
                    id=segment.id,
                    start=round(segment.start, 3),
                    end=round(segment.end, 3),
                    text=segment.text,
                    language=segment.language,
                    sentence_id=segment.sentence_id,
                    source=segment.source,
                    reference=segment.reference,
                    confidence=segment.confidence,
                    original_text=segment.original_text,
                    translation=segment.translation,
                    words=[
                        TranscriptWord(
                            text=word.text,
                            start=round(word.start, 3),
                            end=round(word.end, 3),
                        )
                        for word in segment.words
                    ]
                    if segment.words
                    else None,
                )
                for segment in result.segments
            ],
            audio_path=str(wav_path),
            model=result.model,
            device=result.device,
            compute_type=result.compute_type,
            vram_unloaded=result.vram_unloaded,
            waveform_peaks=waveform_peaks,
        )

    if _wants_sse(request):
        return _stream_async_job(
            request,
            stage="extracting",
            label="Preparing transcription…",
            runner=execute,
            on_cancel=cleanup_wav,
        )

    try:
        return await _run_until_disconnected(
            request, lambda cancel_event: execute(cancel_event, None)
        )
    finally:
        cleanup_wav()


# --------------------------------------------------------------------------- #
# 3. POST /discover-clips
# --------------------------------------------------------------------------- #
@app.post(
    "/discover-clips",
    response_model=DiscoverResponse,
    summary="Keep & Re-roll: propose clips, honouring approved exclusions",
)
async def discover_clips(body: DiscoverRequest, request: Request) -> Any:
    record = _get_transcript(body.transcript_id)
    try:
        provider = analyzer.merge_provider(
            "reasoning", body.provider.to_service() if body.provider else None
        )
    except analyzer.LLMError as exc:
        # Clip finding is a writing-model job: a missing model is a settings
        # problem, so answer 400 instead of dressing it up as a gateway 502.
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    excluded = [item.model_dump() for item in body.excluded_ranges]
    approved = [item.model_dump() for item in body.approved_exemplars]
    rejected = [item.model_dump() for item in body.rejected_exemplars]
    segments = [
        {"start": segment.start, "end": segment.end, "text": segment.text}
        for segment in record.segments
    ]
    duration = record.duration or (
        max((segment.end for segment in record.segments), default=0.0)
    )
    model = provider.model

    async def execute(
        cancel_event: threading.Event,
        emit: Callable[[str, float, str, int | None, int | None], None] | None = None,
    ) -> DiscoverResponse:
        discover_kwargs: dict[str, Any] = {
            "segments": segments,
            "duration": duration,
            "base_prompt": body.base_prompt,
            "session_guide": body.session_guide,
            "refinement_note": body.refinement_note,
            "excluded_ranges": excluded,
            "provider": provider,
            "language": body.language,
            "cancel_event": cancel_event,
            "approved_exemplars": approved,
            "rejected_exemplars": rejected,
        }
        if emit is not None and "on_progress" in inspect.signature(analyzer.discover_clips).parameters:
            discover_kwargs["on_progress"] = emit
        clips = await analyzer.discover_clips(**discover_kwargs)
        return DiscoverResponse(
            clips=[ClipProposal(**clip) for clip in clips],
            model=model,
            excluded_ranges_applied=len(excluded),
        )

    if _wants_sse(request):
        return _stream_async_job(
            request,
            stage="planning",
            label="Preparing clip search…",
            runner=execute,
        )

    return await _run_until_disconnected(
        request, lambda cancel_event: execute(cancel_event, None)
    )


# --------------------------------------------------------------------------- #
# 4. POST /verify-arabic
# --------------------------------------------------------------------------- #
@app.post(
    "/verify-arabic",
    response_model=VerifyArabicResponse,
    summary="Uthmani spelling / Harakat verification (offline Qur'an corpus matching)",
)
async def verify_arabic(request: Request, body: VerifyArabicRequest) -> VerifyArabicResponse:
    if body.lines is not None:
        lines = [
            verify_service.VerifyLine(
                arabic_text=line.arabic_text,
                context_thai=line.context_thai,
                cue_id=line.cue_id,
            )
            for line in body.lines
        ]
        batch = await _run_until_disconnected(
            request,
            lambda cancel_event: verify_service.verify_lines(
                lines, cancel_event=cancel_event
            ),
        )
        return VerifyArabicResponse(
            model=batch.model,
            source="quran" if batch.corpus_lines == len(batch.lines) and batch.lines else "unmatched",
            lines=[
                VerifyArabicLineResult(**verify_service.outcome_payload(outcome))
                for outcome in batch.lines
            ],
        )

    outcome, _exact = await run_in_threadpool(
        verify_service.verify_line_sync,
        verify_service.VerifyLine(
            arabic_text=body.arabic_text,
            context_thai=body.context_thai,
        ),
    )
    return VerifyArabicResponse(
        verified_text=outcome.verified_text,
        correction_applied=outcome.correction_applied,
        notes=outcome.notes,
        model="",
        source=outcome.source,
        reference=outcome.reference,
        confidence=outcome.confidence,
    )


# --------------------------------------------------------------------------- #
# 5. POST /fonts/import
# --------------------------------------------------------------------------- #
FONT_SUFFIXES = {".ttf", ".otf"}
_FONT_MAGIC = (b"\x00\x01\x00\x00", b"OTTO", b"true", b"ttcf")


#: Windows forbidden characters / reserved device names.  This mirrors
#: ``src/lib/filenameTemplate.ts`` so the Step-4 preview shows the exact name the
#: sidecar writes (control chars -> "_", forbidden -> "_", collapse whitespace,
#: strip trailing dots/spaces, prefix reserved device stems, cap at 150 chars).
_FORBIDDEN_CHARS_RE = re.compile(r'[<>:"/\\|?*]')
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f]")
_TRAILING_DOTS_OR_SPACES_RE = re.compile(r"[. ]+$")
_RESERVED_DEVICE_NAME_RE = re.compile(
    r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$", re.IGNORECASE
)


def _sanitize_filename(name: str, fallback: str = "file") -> str:
    """Windows-safe file name, identical to the frontend's sanitizer."""
    cleaned = _CONTROL_CHARS_RE.sub("_", name)
    cleaned = _FORBIDDEN_CHARS_RE.sub("_", cleaned).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    cleaned = _TRAILING_DOTS_OR_SPACES_RE.sub("", cleaned)
    if _RESERVED_DEVICE_NAME_RE.match(cleaned.split(".")[0]):
        cleaned = f"_{cleaned}"
    cleaned = cleaned[:150]
    cleaned = _TRAILING_DOTS_OR_SPACES_RE.sub("", cleaned)
    return cleaned or fallback


MAX_FONT_UPLOAD_BYTES = 50 * 1024 * 1024


def _font_family(path: Path) -> tuple[str, str]:
    """Read the font family/style names from the OpenType ``name`` table.

    Prefers Windows Unicode English (platformID=3, langID=0x0409) and
    typographic family/subfamily (nameID 16/17) over legacy nameID 1/2 so
    resolved names match DirectWrite/libass.
    """
    try:
        from fontTools.ttLib import TTFont  # type: ignore

        with TTFont(str(path), lazy=True, fontNumber=0) as font:
            name_table = font["name"]

            def lookup(name_id: int) -> str | None:
                best: tuple[int, str] | None = None
                for record in name_table.names:
                    if record.nameID != name_id:
                        continue
                    try:
                        text = record.toUnicode().strip()
                    except Exception:
                        continue
                    if not text:
                        continue
                    if record.platformID == 3 and record.langID == 0x0409:
                        score = 0
                    elif record.platformID == 3:
                        score = 1
                    elif record.platformID == 0:
                        score = 2
                    else:
                        score = 3
                    if best is None or score < best[0]:
                        best = (score, text)
                        if score == 0:
                            break
                return best[1] if best is not None else None

            family = lookup(16) or lookup(1) or path.stem
            style = lookup(17) or lookup(2) or "Regular"
            return family, style
    except Exception as exc:  # pragma: no cover - corrupt font files
        logger.warning("Could not read font metadata from %s: %s", path, exc)
        return path.stem, "Regular"


def _atomic_copy_font(source: Path, destination: Path) -> None:
    tmp = destination.with_name(f".{destination.name}.tmp.{uuid.uuid4().hex[:8]}")
    try:
        with source.open("rb") as src, tmp.open("wb") as dst:
            shutil.copyfileobj(src, dst)
            dst.flush()
            os.fsync(dst.fileno())
        os.replace(tmp, destination)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


def _import_font(source: Path, target_dir: Path) -> FontInfo:
    if source.suffix.lower() not in FONT_SUFFIXES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported font type '{source.suffix}'. Use .ttf or .otf.",
        )
    if not source.is_file():
        raise HTTPException(status_code=400, detail=f"Font not found: {source}")
    try:
        size = source.stat().st_size
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f"Cannot read font: {exc}") from exc
    if size > MAX_FONT_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Font file '{source.name}' exceeds the 50 MB limit.",
        )

    with source.open("rb") as handle:
        magic = handle.read(4)
    if magic not in _FONT_MAGIC:
        raise HTTPException(
            status_code=400, detail=f"'{source.name}' is not a valid TTF/OTF font."
        )

    target_dir.mkdir(parents=True, exist_ok=True)
    sanitized = _sanitize_filename(source.name)
    destination = target_dir / sanitized
    if source.resolve() != destination.resolve():
        # If a distinct font already occupies the filename, disambiguate instead
        # of silently clobbering it.
        if destination.is_file():
            import hashlib

            def _sha256(path: Path) -> str:
                h = hashlib.sha256()
                with path.open("rb") as fh:
                    for chunk in iter(lambda: fh.read(65536), b""):
                        h.update(chunk)
                return h.hexdigest()

            if _sha256(destination) != _sha256(source):
                stem = Path(sanitized).stem
                suffix = Path(sanitized).suffix
                digest8 = _sha256(source)[:8]
                destination = target_dir / f"{stem}-{digest8}{suffix}"
        if not destination.exists() or source.resolve() != destination.resolve():
            _atomic_copy_font(source, destination)

    family, style = _font_family(destination)
    return FontInfo(
        family=family,
        style=style,
        path=str(destination),
        format=destination.suffix.lower().lstrip("."),
    )


@app.post(
    "/fonts/import",
    response_model=FontImportResponse,
    summary="Copy .ttf/.otf fonts into backend/fonts and report family names",
)
async def import_fonts(request: Request) -> FontImportResponse:
    content_type = request.headers.get("content-type", "").lower()
    sources: list[Path] = []
    uploads: list[StarletteUploadFile] = []

    if content_type.startswith("multipart/form-data"):
        form = await request.form()
        uploads = [
            item for item in form.getlist("files") if isinstance(item, StarletteUploadFile)
        ]
        if not uploads:
            raise HTTPException(
                status_code=400, detail="No font files uploaded under field 'files'."
            )
    elif content_type.startswith("application/json"):
        try:
            payload = await request.json()
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON body.") from exc
        try:
            body = FontImportRequest.model_validate(payload)
        except ValidationError as exc:
            raise HTTPException(
                status_code=400,
                detail=f"Invalid request body: {exc.errors()[0]['msg']}",
            ) from exc
        sources = [Path(item) for item in body.font_paths]
    else:
        raise HTTPException(
            status_code=415,
            detail="Expected multipart/form-data or application/json.",
        )

    fonts_dir = config.fonts_dir()
    staging = config.work_dir() / "font_uploads" / uuid.uuid4().hex
    imported: list[FontInfo] = []
    families: list[str] = []

    try:
        for upload in uploads:
            suffix = Path(upload.filename or "").suffix.lower()
            if suffix not in FONT_SUFFIXES:
                raise HTTPException(
                    status_code=400,
                    detail=f"Unsupported font type '{suffix}'. Use .ttf or .otf.",
                )
            staging.mkdir(parents=True, exist_ok=True)
            temp = staging / _sanitize_filename(upload.filename or f"font{suffix}")
            total_read = 0
            with temp.open("wb") as handle:
                while True:
                    chunk = await upload.read(65536)
                    if not chunk:
                        break
                    total_read += len(chunk)
                    if total_read > MAX_FONT_UPLOAD_BYTES:
                        raise HTTPException(
                            status_code=413,
                            detail=f"Font upload '{upload.filename}' exceeds the 50 MB limit.",
                        )
                    handle.write(chunk)
            sources.append(temp)

        for source in sources:
            info = await run_in_threadpool(_import_font, source, fonts_dir)
            imported.append(info)
            if info.family not in families:
                families.append(info.family)
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)

    return FontImportResponse(
        imported_fonts=families,
        fonts=imported,
        fonts_dir=str(fonts_dir),
    )


# --------------------------------------------------------------------------- #
# 6. POST /render-batch  (SSE)
# --------------------------------------------------------------------------- #
@dataclass(slots=True)
class _PreparedClip:
    index: int
    clip: RenderClip
    duration: float
    ass_path: Path | None
    srt_path: Path | None
    srt_content: str | None
    output_path: Path
    inserts: tuple[renderer.InsertSpec, ...] = ()


def _resolve_source(body: RenderBatchRequest) -> Path:
    if body.source_path:
        source = Path(body.source_path)
    elif body.transcript_id:
        source = Path(_get_transcript(body.transcript_id).source_path)
    else:
        raise HTTPException(
            status_code=400,
            detail="Provide 'source_path' or 'transcript_id'.",
        )
    if not source.is_file():
        raise HTTPException(status_code=400, detail=f"Source video not found: {source}")
    return source


def _mkdir_checked(directory: Path) -> Path:
    """Create a directory, reporting an unwritable path as a 400 (not a 500)."""
    try:
        directory.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Cannot create directory '{directory}': {exc}",
        ) from exc
    return directory


def _output_directory(body: RenderBatchRequest, source: Path) -> Path:
    if body.output_dir:
        directory = Path(body.output_dir)
    else:
        directory = source.parent / "exports"
    return _mkdir_checked(directory)


_TEMPLATE_TOKEN_RE = re.compile(r"\{(LectureName|Title|Clip|Resolution|\d{2,3})\}")


def _apply_template(template: str, *, index: int, title: str, source: Path, resolution: str) -> str:
    safe_title = _sanitize_filename(title, "clip")
    values = {
        "LectureName": source.stem,
        "Title": safe_title,
        "Clip": f"{index + 1:02d}",
        "Resolution": resolution,
    }

    def _sub(match: re.Match[str]) -> str:
        token = match.group(1)
        if token in values:
            return values[token]
        return f"{index + 1:0{len(token)}d}"

    rendered = _TEMPLATE_TOKEN_RE.sub(_sub, template)
    return _sanitize_filename(rendered, f"clip_{index + 1:02d}")


def _resolve_output_path(
    clip: RenderClip,
    *,
    index: int,
    body: RenderBatchRequest,
    source: Path,
    output_dir: Path,
) -> Path:
    if clip.output_path:
        candidate = Path(clip.output_path)
        if candidate.is_absolute():
            if not candidate.name:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid output path '{clip.output_path}': missing filename.",
                )
            _mkdir_checked(candidate.parent)
            name = _sanitize_filename(candidate.name, f"clip_{index + 1:02d}")
            if not name.lower().endswith(".mp4"):
                name += ".mp4"
            return candidate.with_name(name)
        name = _sanitize_filename(candidate.name)
    else:
        name = _apply_template(
            body.filename_template,
            index=index,
            title=clip.title,
            source=source,
            resolution=body.resolution,
        )
    if not name.lower().endswith(".mp4"):
        name += ".mp4"
    return output_dir / name


#: ``line_height_pad`` is a CSS-style multiplier, but ASS has no line-height
#: field.  Extra leading is mapped to an equivalent upward shift of the bottom
#: anchor (``MarginV``) so the burned line sits where the preview draws it.
_MAX_LINE_HEIGHT_PAD = 3.0


def _style_from_spec(base: subtitle_gen.StyleConfig, spec: StyleSpec) -> subtitle_gen.StyleConfig:
    """Merge the Settings StyleSpec over a default style.

    ``box_opacity > 0`` switches the style to ``BorderStyle 3`` (opaque box)
    with ``BackColour`` alpha derived from the opacity; ``line_height_pad``
    shifts ``MarginV`` by the extra leading; ``outline_color`` is per style.
    """
    size = spec.size or base.size
    margin_v = base.margin_v if spec.margin_v is None else spec.margin_v
    pad = 1.0 if spec.line_height_pad is None else spec.line_height_pad
    pad = min(_MAX_LINE_HEIGHT_PAD, max(1.0, pad))
    if pad > 1.0:
        margin_v = max(0, margin_v + round((pad - 1.0) * size / 2))

    border_style = base.border_style
    back_color = base.back_color
    back_alpha = base.back_alpha
    if spec.box_opacity is not None and spec.box_opacity > 0:
        border_style = 3
        back_color = "#000000"
        # ASS alpha is inverted: 00 = opaque, FF = fully transparent.
        back_alpha = f"{round((1.0 - min(1.0, spec.box_opacity)) * 255):02X}"
    elif spec.box_opacity is not None:
        border_style = 1
        back_color = "#000000"
        back_alpha = "80"

    return subtitle_gen.StyleConfig(
        name=base.name,
        font=spec.font or base.font,
        size=size,
        primary_color=spec.color or base.primary_color,
        outline_color=spec.outline_color or base.outline_color,
        back_color=back_color,
        bold=base.bold if spec.bold is None else spec.bold,
        outline=base.outline if spec.outline is None else spec.outline,
        shadow=base.shadow if spec.shadow is None else spec.shadow,
        margin_v=margin_v,
        margin_l=base.margin_l if spec.margin_l is None else spec.margin_l,
        margin_r=base.margin_r if spec.margin_r is None else spec.margin_r,
        spacing=base.spacing,
        encoding=base.encoding,
        border_style=border_style,
        back_alpha=back_alpha,
    )


def _unique_output_path(
    output_path: Path, *, index: int, used_names: set[tuple[Path, str]] | set[str]
) -> Path:
    """Case-insensitive duplicate-name guard scoped by parent directory.

    Windows NTFS is case-insensitive, so ``Intro.mp4`` and ``intro.mp4`` in the
    same folder must collide and receive ``_01``/``_02`` suffixes.
    """
    parent = output_path.parent
    key_lower = output_path.name.lower()

    def _is_used(name: str) -> bool:
        return (parent, name.lower()) in used_names or name.lower() in used_names

    def _mark_used(name: str) -> None:
        used_names.add((parent, name.lower()))  # type: ignore[arg-type]

    if not _is_used(key_lower):
        _mark_used(output_path.name)
        return output_path

    stem = output_path.stem
    suffix = output_path.suffix
    attempt = index + 1
    candidate = f"{stem}_{attempt:02d}{suffix}"
    while _is_used(candidate):
        attempt += 1
        candidate = f"{stem}_{attempt:02d}{suffix}"
    _mark_used(candidate)
    return output_path.with_name(candidate)


def _cues_for_clip(clip: RenderClip, *, timebase: str) -> list[subtitle_gen.Cue]:
    cues: list[subtitle_gen.Cue] = []
    for item in clip.subtitles:
        offset = clip.start if timebase == "source" else 0.0
        if item.end <= offset:
            continue
        start = max(0.0, item.start - offset)
        end = max(0.0, item.end - offset)
        if end <= start:
            continue
        cues.append(
            subtitle_gen.Cue(
                start=start,
                end=end,
                arabic=item.arabic,
                thai=item.thai,
            )
        )
    return cues


def _write_srt_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{uuid.uuid4().hex[:8]}")
    try:
        tmp.write_text(content, encoding="utf-8", newline="\n")
        os.replace(tmp, path)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


def _prepare_clips(
    body: RenderBatchRequest, source: Path, job_id: str
) -> list[_PreparedClip]:
    output_dir = _output_directory(body, source)
    work = config.work_dir() / "jobs" / job_id
    _mkdir_checked(work)

    default_arabic, default_thai = subtitle_gen.default_styles(body.resolution)
    arabic_style = _style_from_spec(default_arabic, body.styles.arabic)
    thai_style = _style_from_spec(default_thai, body.styles.thai)

    prepared: list[_PreparedClip] = []
    used_names: set[tuple[Path, str]] = set()

    for index, clip in enumerate(body.clips):
        duration = round(clip.end - clip.start, 3)
        cues = _cues_for_clip(clip, timebase=body.subtitle_timebase)
        stem = f"clip_{index + 1:02d}"

        output_path = _unique_output_path(
            _resolve_output_path(
                clip,
                index=index,
                body=body,
                source=source,
                output_dir=output_dir,
            ),
            index=index,
            used_names=used_names,
        )

        ass_path: Path | None = None
        has_subtitles = False
        if any(cue.has_arabic() or cue.has_thai() for cue in cues):
            candidate_ass = work / f"{stem}.ass"
            ass_doc = subtitle_gen.write_ass(
                candidate_ass,
                cues=cues,
                resolution=body.resolution,
                arabic_style=arabic_style,
                thai_style=thai_style,
                title=f"{body.project_name} - {clip.title or stem}",
                clip_duration=duration,
            )
            if ass_doc.cue_count > 0:
                ass_path = candidate_ass
                has_subtitles = True
            else:
                with contextlib.suppress(OSError):
                    candidate_ass.unlink(missing_ok=True)

        # Defer .srt writing until after FFmpeg succeeds so cancelled/failed
        # clips never leave orphaned sidecars in output_dir.
        srt_path: Path | None = None
        srt_content: str | None = None
        if body.export_srt and has_subtitles:
            built_srt = subtitle_gen.build_srt(cues, clip_duration=duration)
            if built_srt:
                srt_path = output_path.with_suffix(".srt")
                srt_content = built_srt

        inserts_for_clip: list[renderer.InsertSpec] = []
        for item in sorted(clip.inserts, key=lambda entry: (entry.start, entry.end)):
            ins_path = Path(item.path)
            if not ins_path.is_file():
                raise HTTPException(
                    status_code=400,
                    detail=f"Insert media not found: {ins_path}",
                )
            start = max(0.0, min(duration, float(item.start)))
            end = max(0.0, min(duration, float(item.end)))
            if end - start < 0.05:
                continue
            inserts_for_clip.append(
                renderer.InsertSpec(
                    path=ins_path,
                    kind=item.kind,
                    start=start,
                    end=end,
                    source_start=max(0.0, float(item.source_start)) if item.kind == "video" else 0.0,
                    x=item.x,
                    y=item.y,
                    width=item.width,
                    height=item.height,
                    fit=item.fit,
                    muted=item.muted,
                    fade=item.fade,
                )
            )

        prepared.append(
            _PreparedClip(
                index=index,
                clip=clip,
                duration=duration,
                ass_path=ass_path,
                srt_path=srt_path,
                srt_content=srt_content,
                output_path=output_path,
                inserts=tuple(inserts_for_clip),
            )
        )

    return prepared


def _sse(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _stream_batch(
    job_id: str,
    prepared: list[_PreparedClip],
    body: RenderBatchRequest,
    source: Path,
    *,
    cancel_event: threading.Event | None = None,
) -> Iterator[str]:
    total = len(prepared)
    started = time.monotonic()
    failures = 0
    last_overall = 0.0
    nvenc_failed_in_batch = False

    yield _sse(
        "start",
        {
            "job_id": job_id,
            "status": "processing",
            "progress": 0.0,
            "clip_count": total,
            "resolution": body.resolution,
            "framing": body.framing,
            "source_path": str(source),
            "output_dir": str(prepared[0].output_path.parent) if prepared else "",
            "clips": [
                {
                    "index": item.index,
                    "start": item.clip.start,
                    "end": item.clip.end,
                    "duration": item.duration,
                    "output_path": str(item.output_path),
                    "ass_path": str(item.ass_path) if item.ass_path else None,
                    "srt_path": str(item.srt_path) if item.srt_path else None,
                }
                for item in prepared
            ],
        },
    )

    for position, item in enumerate(prepared):
        if cancel_event is not None and cancel_event.is_set():
            break
        render_job = renderer.RenderJob(
            source=source,
            output=item.output_path,
            start=item.clip.start,
            duration=item.duration,
            resolution=body.resolution,
            framing=body.framing,
            ass_path=item.ass_path,
            fonts_dir=config.fonts_dir(),
            use_nvenc=body.use_nvenc and not nvenc_failed_in_batch,
            inserts=item.inserts,
        )

        encoder = "unknown"
        try:
            for update in renderer.render(render_job, cancel_event=cancel_event):
                encoder = update.get("encoder", encoder)
                if update.get("failed_encoder") == "h264_nvenc":
                    nvenc_failed_in_batch = True
                clip_progress = float(update.get("clip_progress", 0.0))
                if not math.isfinite(clip_progress):
                    clip_progress = 0.0
                clip_progress = min(1.0, max(0.0, clip_progress))
                overall = min(1.0, max(last_overall, (position + clip_progress) / total))
                last_overall = overall
                stage = str(update.get("stage", "encoding"))
                event_name = "fallback" if stage == "fallback" else "progress"
                yield _sse(
                    event_name,
                    {
                        "job_id": job_id,
                        "status": "processing",
                        "progress": round(overall, 4),
                        "clip_index": item.index,
                        "clip_count": total,
                        "clip_progress": round(clip_progress, 4),
                        "encoder": encoder,
                        "failed_encoder": update.get("failed_encoder"),
                        "reason": update.get("reason"),
                        "stage": stage,
                        "output_path": str(item.output_path),
                        "elapsed": round(time.monotonic() - started, 2),
                    },
                )
        except JobCancelled:
            return
        except Exception as exc:
            failures += 1
            logger.exception("Clip %s failed", item.index)
            yield _sse(
                "clip_error",
                {
                    "job_id": job_id,
                    "status": "error",
                    "progress": round(last_overall, 4),
                    "clip_index": item.index,
                    "clip_count": total,
                    "detail": str(exc),
                    "output_path": str(item.output_path),
                },
            )
            continue

        if item.srt_path is not None and item.srt_content is not None:
            try:
                _write_srt_atomic(item.srt_path, item.srt_content)
            except OSError as exc:
                logger.warning("Could not write SRT sidecar %s: %s", item.srt_path, exc)

        last_overall = max(last_overall, (position + 1) / total)
        yield _sse(
            "clip_done",
            {
                "job_id": job_id,
                "status": "processing",
                "progress": round(min(1.0, last_overall), 4),
                "clip_index": item.index,
                "clip_count": total,
                "encoder": encoder,
                "output_path": str(item.output_path),
                "srt_path": str(item.srt_path) if item.srt_path else None,
                "duration": item.duration,
                "elapsed": round(time.monotonic() - started, 2),
            },
        )

    if cancel_event is not None and cancel_event.is_set():
        return

    final_status = "completed" if failures == 0 else ("error" if failures == total else "completed")
    yield _sse(
        "done",
        {
            "job_id": job_id,
            "status": final_status,
            "progress": 1.0,
            "clip_count": total,
            "failed_clips": failures,
            "rendered_clips": total - failures,
            "elapsed": round(time.monotonic() - started, 2),
            "output_dir": str(prepared[0].output_path.parent) if prepared else "",
        },
    )


async def _stream_batch_async(
    request: Request,
    job_id: str,
    prepared: list[_PreparedClip],
    body: RenderBatchRequest,
    source: Path,
) -> AsyncIterator[str]:
    """Drive `_stream_batch` on a worker thread with active disconnect killing."""
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[str | None] = asyncio.Queue()
    cancel_event = threading.Event()

    def _produce() -> None:
        try:
            for frame in _stream_batch(
                job_id, prepared, body, source, cancel_event=cancel_event
            ):
                if cancel_event.is_set():
                    break
                with contextlib.suppress(RuntimeError):
                    loop.call_soon_threadsafe(queue.put_nowait, frame)
        except Exception:  # pragma: no cover - errors already yielded as clip_error
            logger.exception("Render batch worker failed")
        finally:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(queue.put_nowait, None)

    worker = threading.Thread(target=_produce, name=f"render-{job_id[:8]}", daemon=True)
    worker.start()

    try:
        while True:
            if await request.is_disconnected():
                cancel_event.set()
                break
            try:
                frame = await asyncio.wait_for(queue.get(), timeout=0.5)
            except TimeoutError:
                continue
            if frame is None:
                break
            yield frame
    finally:
        cancel_event.set()
        threading.Thread(
            target=lambda: _safe_prune_after_render(),
            name="post-render-prune",
            daemon=True,
        ).start()


def _safe_prune_after_render() -> None:
    try:
        _prune_work_dir()
    except Exception:  # noqa: BLE001
        logger.exception("Post-render cache prune failed")


@app.post(
    "/render-batch",
    summary="Render clips with burned dual-style subtitles; streams SSE progress",
    response_class=StreamingResponse,
)
async def render_batch(request: Request, body: RenderBatchRequest) -> StreamingResponse:
    if not config.ffmpeg_path():
        raise HTTPException(
            status_code=503,
            detail="ffmpeg.exe is not available to the sidecar.",
        )
    source = await run_in_threadpool(_resolve_source, body)
    job_id = uuid.uuid4().hex
    prepared = await run_in_threadpool(_prepare_clips, body, source, job_id)

    return StreamingResponse(
        _stream_batch_async(request, job_id, prepared, body, source),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #
def _start_parent_watchdog() -> None:
    """Exit the sidecar when the Tauri shell that spawned it dies.

    The shell kills the sidecar on a graceful window close, but a crash or
    "End task" in Task Manager bypasses that path. The shell passes its own PID
    as ``TAFSEER_PARENT_PID``; a daemon thread waits on the parent process
    handle and shuts the sidecar down (terminating active FFmpeg children)
    when the parent exits. No-op outside Windows or when the variable is unset
    (source runs, tests, cloud-only setups).
    """
    raw = os.environ.get("TAFSEER_PARENT_PID")
    if not raw or sys.platform != "win32":
        return
    try:
        parent_pid = int(raw)
    except ValueError:
        return

    def watch() -> None:
        import ctypes

        SYNCHRONIZE = 0x00100000
        INFINITE = 0xFFFFFFFF
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, parent_pid)
        if not handle:
            return
        try:
            kernel32.WaitForSingleObject(handle, INFINITE)
        finally:
            kernel32.CloseHandle(handle)
        logger.warning(
            "Tauri shell (pid %s) exited; shutting the sidecar down.", parent_pid
        )
        try:
            renderer.terminate_active_processes()
            transcriber.terminate_active_processes()
        except Exception:  # pragma: no cover - best effort on abrupt shutdown
            logger.exception("Could not terminate FFmpeg children on parent exit.")
        try:
            transcriber.get_transcriber().unload()
        except Exception:  # pragma: no cover - best effort on abrupt shutdown
            pass
        with contextlib.suppress(Exception):
            logging.shutdown()
        os._exit(0)

    threading.Thread(target=watch, name="parent-watchdog", daemon=True).start()


def main() -> None:
    global _BOUND_PORT
    import socket
    import uvicorn

    host = config.host()
    requested = config.port()
    if requested == 0:
        # Bind atomically and hand the listening socket to uvicorn.  Do NOT use
        # uvicorn's `fd=` option here: on Windows its startup path calls
        # socket.fromfd(fd, socket.AF_UNIX, ...) and AF_UNIX is unavailable,
        # which kills the sidecar immediately after the handshake line.
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, 0))
        sock.listen(2048)
        port = sock.getsockname()[1]
        server = uvicorn.Server(
            uvicorn.Config(
                app,
                host=host,
                port=port,
                log_level="info",
                log_config=None,
            )
        )
    else:
        port = requested
        sock = None
        server = None

    _BOUND_PORT = port

    logger.info(
        "%s %s starting on http://%s:%s (ffmpeg=%s, fonts=%s, work=%s)",
        config.APP_NAME,
        config.APP_VERSION,
        host,
        port,
        config.ffmpeg_path() or "NOT FOUND",
        config.fonts_dir(),
        config.work_dir(),
    )
    _start_parent_watchdog()
    # ``log_config=None`` keeps uvicorn's loggers propagating to the root
    # handlers installed by ``_setup_logging``: uvicorn's default dictConfig
    # gives them propagate=False handlers, so server/access lines would never
    # reach sidecar.log.
    if server is not None:
        server.run(sockets=[sock])
    else:
        uvicorn.run(
            app,
            host=host,
            port=port,
            log_level="info",
            log_config=None,
        )
    if sock is not None:
        with contextlib.suppress(OSError):
            sock.close()


if __name__ == "__main__":
    multiprocessing.freeze_support()
    main()
