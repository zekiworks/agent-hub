"""Transcripts that are not speech: what Whisper writes for noise, silence or a sound too short to hear.

Kept apart from server.py (which loads the model at import) so it can be tested on its own.
"""

import re

# What Whisper writes for a moment of noise or silence (learned from subtitled videos), with full confidence, so
# segment scores cannot catch it. A transcript that is only one of these is no speech.
SILENCE_PHRASES = {
    "altyazı m.k.",
    "altyazı m.k",
    "altyazı m.",
    "izlediğiniz için teşekkür ederim.",
    "izlediğiniz için teşekkürler.",
    "abone olmayı unutmayın.",
    "thank you for watching.",
    "thanks for watching!",
    "thank you.",
    "subtitles by the amara.org community",
}
_PHRASES = {p.rstrip(".!?…") for p in SILENCE_PHRASES}

# A short piece repeated over and over with no letter anywhere: "6.0.0.0.0.0.0.0.0", "1 1 1 1 1 1" (Ümit #10784). Spoken
# numbers, codes and versions ("2026", "3.14159", "4.7.1", "100 000") are not like that and pass (codex-ui #10797).
_REPEATED = re.compile(r"(.{1,3}?)\1{5,}")


def wordless(text: str) -> bool:
    """True for a transcript without a letter or digit: ". ." for a sound in a call, by whichever model."""
    return not any(ch.isalnum() for ch in text)


def no_speech(text: str) -> bool:
    """What Whisper writes for no speech: True for a wordless transcript, for one of SILENCE_PHRASES (Python
    lowercases "İ" to "i" plus a combining dot, so it is folded first; end punctuation ignored), or a letter-free
    transcript that is mostly one short piece repeated."""
    plain = text.replace("İ", "i").lower().strip().rstrip(".!?…").strip()
    if plain in _PHRASES or wordless(plain):
        return True
    if any(ch.isalpha() for ch in plain):
        return False
    run = _REPEATED.search(plain)
    return run is not None and len(run.group(0)) >= 0.6 * len(plain)


def unloop(text: str) -> str:
    """The text with a word or short phrase written three or more times in a row kept once (twice stays): server.py
    uses it to spot a possible Whisper loop (Can #20953, #20969)."""
    parts = re.split(r"(?<=[,.])\s+", text)
    norm = [re.sub(r"\W", "", p).lower() for p in parts]
    out: list[str] = []
    i = 0
    while i < len(parts):
        j = i
        while j + 1 < len(parts) and norm[j + 1] == norm[i] and norm[i]:
            j += 1
        out.extend([parts[j]] if j - i >= 2 else parts[i : j + 1])
        i = j + 1
    return " ".join(out)


# "h.h.h.h.h.h.h.h", "an-an-an-an-an-an", "VFNM-vFNM-vFNM-vFNM": one piece with a mark in it, over and over in one word.
_STUTTER = re.compile(r"([^\W\d_]{1,8}[.\-,'’])\1{4,}", re.IGNORECASE)


def unstutter(text: str) -> str:
    """The text with what Whisper loops within a word there once (call #47721): "n-n-n-n-n-not" stays "n-not", as it may
    have been said so, and "not" is what counts (Codex #47840)."""
    return _STUTTER.sub(r"\1", text)
