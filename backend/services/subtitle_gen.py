"""Dual-style Advanced SubStation Alpha (.ass) + .srt generator.

The plan requires two independent styles inside a single ``.ass`` file so the
Arabic Quranic line and its Thai translation can carry different fonts, sizes,
colours and vertical Harakat padding, while ``PlayResX``/``PlayResY`` stay
locked to the export resolution.  FFmpeg then burns the file with
``ass=...:fontsdir=...`` so imported fonts resolve identically to the React
preview.

Colour note: ASS stores colours as ``&HAABBGGRR`` (alpha first, BGR order).
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

import config


# --------------------------------------------------------------------------- #
# Data transfer objects
# --------------------------------------------------------------------------- #
@dataclass(slots=True)
class Cue:
    """One subtitle block: optional Arabic line + optional Thai line."""

    start: float
    end: float
    arabic: str = ""
    thai: str = ""

    def has_arabic(self) -> bool:
        return bool(self.arabic.strip())

    def has_thai(self) -> bool:
        return bool(self.thai.strip())


@dataclass(slots=True)
class StyleConfig:
    name: str
    font: str
    size: int
    primary_color: str = "#FFFFFF"
    outline_color: str = "#000000"
    back_color: str = "#000000"
    bold: bool = False
    outline: float = 2.0
    shadow: float = 1.0
    margin_v: int = 150
    margin_l: int = 60
    margin_r: int = 60
    spacing: float = 0.0
    encoding: int = 1
    border_style: int = 1
    #: ASS alpha for ``BackColour`` (``00`` = opaque, ``FF`` = transparent).
    #: ``BorderStyle 1`` uses it for the shadow; ``BorderStyle 3`` for the box.
    back_alpha: str = "80"


@dataclass(slots=True)
class AssDocument:
    content: str
    cue_count: int
    style_names: list[str] = field(default_factory=lambda: ["ArabicStyle", "ThaiStyle"])


RESOLUTIONS: dict[str, tuple[int, int]] = {
    "1080x1920": (1080, 1920),
    "1920x1080": (1920, 1080),
}


# --------------------------------------------------------------------------- #
# Formatting helpers
# --------------------------------------------------------------------------- #
def parse_resolution(resolution: str) -> tuple[int, int]:
    if resolution not in RESOLUTIONS:
        raise ValueError(f"Unsupported resolution '{resolution}'")
    return RESOLUTIONS[resolution]


def ass_color(value: str, alpha: str = "00") -> str:
    """Normalise ``#RRGGBB`` / ``RRGGBB`` / ``&H...`` into ``&HAABBGGRR``."""
    raw = value.strip()
    if raw.upper().startswith("&H"):
        digits = raw[2:]
        return "&H" + digits.upper().rjust(8, "0")

    hex_digits = raw.lstrip("#")
    if len(hex_digits) == 6:
        red, green, blue = (
            hex_digits[0:2],
            hex_digits[2:4],
            hex_digits[4:6],
        )
        return f"&H{alpha}{blue}{green}{red}".upper()
    raise ValueError(f"Unsupported ASS colour '{value}'")


def format_ass_time(seconds: float) -> str:
    """Format ``H:MM:SS.cc``; centiseconds are rounded before the carry.

    Rounding the seconds field directly used to emit ``0:00:60.00`` for cue
    boundaries in the 59.995-59.999 s window; carrying centiseconds first keeps
    every field in range.
    """
    total_centis = max(0, round(max(0.0, float(seconds)) * 100))
    hours, remainder = divmod(total_centis, 360_000)
    minutes, remainder = divmod(remainder, 6_000)
    secs, centis = divmod(remainder, 100)
    return f"{hours}:{minutes:02d}:{secs:02d}.{centis:02d}"


def format_srt_time(seconds: float) -> str:
    total_ms = round(max(0.0, float(seconds)) * 1000)
    hours, remainder = divmod(total_ms, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


#: Fullwidth reverse solidus (U+FF3C): looks like a backslash but is not an ASS
#: escape, so an editor-typed ``\N`` / ``\n`` / ``\h`` renders as plain text.
_SAFE_BACKSLASH = "\uFF3C"


def escape_ass_text(text: str, *, rtl: bool = False) -> str:
    """Escape ASS override syntax and turn newlines into hard breaks.

    Literal ``\\N``/``\\n``/``\\h`` sequences typed by the editor are neutralised
    (leading backslash replaced) so libass cannot interpret them as line breaks
    or overrides; real newlines still become ``\\N``. When ``rtl`` is True, each
    physical line is wrapped in Unicode RLE/PDF so libass/FriBidi matches HTML
    ``dir="rtl"`` for punctuation and verse numbers.
    """
    cleaned = text.replace("{", "\\{").replace("}", "\\}")
    for sequence in ("\\N", "\\n", "\\h"):
        cleaned = cleaned.replace(sequence, _SAFE_BACKSLASH + sequence[1:])
    cleaned = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    lines = [line.strip() for line in cleaned.split("\n") if line.strip()]
    if rtl:
        lines = [f"\u202B{line}\u202C" for line in lines]
    return "\\N".join(lines)


# --------------------------------------------------------------------------- #
# Default styles (loaded from backend/data/subtitle_contract.json)
# --------------------------------------------------------------------------- #
_CONTRACT_PATH = config.RESOURCE_DIR / "data" / "subtitle_contract.json"


@lru_cache(maxsize=1)
def _load_style_contract() -> dict[str, dict[str, dict[str, object]]]:
    return json.loads(_CONTRACT_PATH.read_text(encoding="utf-8"))


def _style_from_contract(raw: dict[str, object]) -> StyleConfig:
    box_opacity = float(raw.get("boxOpacity") or 0.0)
    border_style = 3 if box_opacity > 0 else 1
    back_alpha = (
        f"{round((1.0 - min(1.0, box_opacity)) * 255):02X}"
        if box_opacity > 0
        else "80"
    )
    return StyleConfig(
        name=str(raw["name"]),
        font=str(raw["font"]),
        size=int(raw["size"]),
        primary_color=str(raw["primaryColor"]),
        outline_color=str(raw.get("outlineColor", "#000000")),
        back_color=str(raw.get("backColor", "#000000")),
        bold=bool(raw.get("bold", False)),
        outline=float(raw.get("outline", 2.0)),
        shadow=float(raw.get("shadow", 1.0)),
        margin_v=int(raw["marginV"]),
        margin_l=int(raw["marginL"]),
        margin_r=int(raw["marginR"]),
        border_style=border_style,
        back_alpha=back_alpha,
    )


def default_styles(resolution: str) -> tuple[StyleConfig, StyleConfig]:
    """Plan defaults: warm gold Uthmani Arabic above crisp white Thai."""
    parse_resolution(resolution)
    entry = _load_style_contract()[resolution]
    return _style_from_contract(entry["arabic"]), _style_from_contract(entry["thai"])


# --------------------------------------------------------------------------- #
# .ass document
# --------------------------------------------------------------------------- #
def _style_line(style: StyleConfig) -> str:
    bold = -1 if style.bold else 0
    if style.border_style == 3:
        # In libass BorderStyle=3 ("Opaque box"), OutlineColour paints the box
        # fill and alpha; BackColour only paints a separate drop shadow if Shadow>0.
        outline_colour = ass_color(style.back_color, alpha=style.back_alpha)
        back_colour = "&HFF000000"
        shadow_value = "0"
    else:
        outline_colour = ass_color(style.outline_color)
        back_colour = ass_color(style.back_color, alpha=style.back_alpha)
        shadow_value = f"{style.shadow:g}"
    safe_font = style.font.replace(",", " ").replace("\r", " ").replace("\n", " ").strip()
    safe_name = style.name.replace(",", " ").replace("\r", " ").replace("\n", " ").strip()
    return ",".join(
        [
            safe_name,
            safe_font,
            str(style.size),
            ass_color(style.primary_color),
            ass_color(style.primary_color),  # SecondaryColour (unused, karaoke)
            outline_colour,
            back_colour,
            str(bold),
            "0",  # Italic
            "0",  # Underline
            "0",  # StrikeOut
            "100",  # ScaleX
            "100",  # ScaleY
            f"{style.spacing:g}",
            "0",  # Angle
            str(style.border_style),
            f"{style.outline:g}",
            shadow_value,
            "2",  # Alignment: bottom centre
            str(style.margin_l),
            str(style.margin_r),
            str(style.margin_v),
            str(style.encoding),
        ]
    )


def build_ass(
    cues: list[Cue],
    *,
    resolution: str = "1080x1920",
    arabic_style: StyleConfig | None = None,
    thai_style: StyleConfig | None = None,
    title: str = "Tafseer Clipper",
    clip_duration: float | None = None,
) -> AssDocument:
    """Render a dual-style ``.ass`` document.

    Cue times are clip-relative seconds.  Each cue emits up to two ``Dialogue``
    events (``ArabicStyle`` stacked above ``ThaiStyle``) so both lines keep
    independent fonts, margins and Harakat padding.
    """
    width, height = parse_resolution(resolution)
    default_arabic, default_thai = default_styles(resolution)
    arabic = arabic_style or default_arabic
    thai = thai_style or default_thai

    safe_title = title.replace("\r", " ").replace("\n", " ").strip()
    header = [
        "[Script Info]",
        "; Generated by Tafseer Clipper - do not edit by hand",
        f"Title: {safe_title}",
        "ScriptType: v4.00+",
        "WrapStyle: 2",
        f"PlayResX: {width}",
        f"PlayResY: {height}",
        "ScaledBorderAndShadow: yes",
        "YCbCr Matrix: TV.709",
        "",
        "[V4+ Styles]",
        (
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, "
            "OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, "
            "ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, "
            "MarginL, MarginR, MarginV, Encoding"
        ),
        f"Style: {_style_line(arabic)}",
        f"Style: {_style_line(thai)}",
        "",
        "[Events]",
        (
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, "
            "Effect, Text"
        ),
    ]

    events: list[str] = []
    emitted = 0
    for cue in cues:
        raw_end = float(cue.end)
        if raw_end <= 0.0:
            continue
        start = max(0.0, float(cue.start))
        if raw_end <= start:
            continue
        end = raw_end
        if clip_duration is not None:
            end = min(end, float(clip_duration))
            if end <= start:
                continue

        if cue.has_arabic():
            events.append(
                f"Dialogue: 0,{format_ass_time(start)},{format_ass_time(end)},{arabic.name},,0,0,0,,{escape_ass_text(cue.arabic, rtl=True)}"
            )
            emitted += 1
        if cue.has_thai():
            events.append(
                f"Dialogue: 0,{format_ass_time(start)},{format_ass_time(end)},{thai.name},,0,0,0,,{escape_ass_text(cue.thai)}"
            )
            emitted += 1

    content = "\n".join(header + events) + "\n"
    return AssDocument(
        content=content,
        cue_count=emitted,
        style_names=[arabic.name, thai.name],
    )


def write_ass(path: str | Path, **kwargs) -> AssDocument:
    document = build_ass(**kwargs)
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(document.content, encoding="utf-8", newline="\n")
    return document


# --------------------------------------------------------------------------- #
# .srt sidecar
# --------------------------------------------------------------------------- #
def build_srt(cues: list[Cue], *, clip_duration: float | None = None) -> str:
    blocks: list[str] = []
    index = 0
    for cue in cues:
        raw_end = float(cue.end)
        if raw_end <= 0.0:
            continue
        start = max(0.0, float(cue.start))
        if raw_end <= start:
            continue
        end = raw_end
        if clip_duration is not None:
            end = min(end, float(clip_duration))
            if end <= start:
                continue

        lines: list[str] = []
        if cue.has_arabic():
            lines.append(cue.arabic.strip())
        if cue.has_thai():
            lines.append(cue.thai.strip())
        if not lines:
            continue

        index += 1
        blocks.append(
            f"{index}\n"
            f"{format_srt_time(start)} --> {format_srt_time(end)}\n"
            + "\n".join(lines)
        )
    return "\n\n".join(blocks) + ("\n" if blocks else "")


def write_srt(path: str | Path, cues: list[Cue], *, clip_duration: float | None = None) -> Path:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(build_srt(cues, clip_duration=clip_duration), encoding="utf-8")
    return target
