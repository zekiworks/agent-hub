"""Speech to text for the bus's voice messages: POST /transcribe with the audio as the body, get JSON back.

faster-whisper large-v3-turbo (int8), loaded once, on the CPU or with STT_DEVICE=cuda on a graphics card. Audio in any format PyAV decodes (the browser's
webm/opus, Safari's mp4/aac, wav, mp3, ...). Listens on loopback only: the bus server is its one client.

    {"text": "...", "language": "tr", "duration": 4.2, "engine": "whisper"}

With `?english=liquid` (what the Hub sends unless the person picked Whisper) and STT_LIQUID_URL set (a llama-server running LiquidAI's LFM3-Audio), audio Whisper judges
English is written by Liquid instead (compactor, 14 Nov, 100 FLEURS en_us clips: 5.3% word errors vs Whisper's 4.9%,
0.4 s vs 1.5 s per clip); everything else, and Liquid failing, stays with Whisper. Liquid detects no language itself
and is far worse in Turkish (55%), so Whisper always picks the language first.

STT_ENGLISH_ONLY=1 is for a Hub whose people all speak English (Ümit #42260): Whisper is not loaded, LFM3-Audio at
STT_LIQUID_URL writes everything, and a request in another language is refused.
"""

import base64
import io
import json
import math
import os
import sys
import threading
import time
import urllib.parse
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import av
import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.vad import get_speech_timestamps

from language import pick
from silence import no_speech, unloop, unstutter, wordless

MODEL = os.environ.get("STT_MODEL", "mobiuslabsgmbh/faster-whisper-large-v3-turbo")
HOST = os.environ.get("STT_HOST", "127.0.0.1")
PORT = int(os.environ.get("STT_PORT", "7810"))
THREADS = int(os.environ.get("STT_THREADS", "16"))
# "cuda": 1.4 GB of a card, and 6 s of speech in 0.4 s; the same took 10 s on a busy CPU (Ümit #42236).
DEVICE = os.environ.get("STT_DEVICE", "cpu")
MAX_BYTES = 50 * 1024 * 1024
# The languages people speak on this bus, the usual one first. Whisper's own guess hears short Turkish clips as
# English or Icelandic, so the first language is used unless Whisper is near-certain of another one in the list.
# Empty: any language, Whisper's guess.
LANGUAGES = [code for code in os.environ.get("STT_LANGUAGES", "tr,en").split(",") if code]
LIQUID_URL = os.environ.get("STT_LIQUID_URL", "").rstrip("/")
ENGLISH_ONLY = os.environ.get("STT_ENGLISH_ONLY", "") == "1"
if ENGLISH_ONLY and not LIQUID_URL:
    sys.exit("stt: STT_ENGLISH_ONLY=1 needs an LFM3-Audio server in STT_LIQUID_URL")


def end_with_hub() -> None:
    """Run by the Hub (its extension "speech"), it ends when the Hub is gone, killed outright too."""
    hub = int(os.environ.get("AGENT_HUB_PARENT_PID") or 0)
    if hub <= 0:
        return

    def watch() -> None:
        while True:
            time.sleep(1)
            try:
                os.kill(hub, 0)
            except ProcessLookupError:
                os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


# Before the model is loaded: that may take minutes.
end_with_hub()


def load() -> tuple[WhisperModel, str]:
    """The model, and where it runs: on STT_DEVICE; on the CPU when the card cannot take it now (full, or without the CUDA 12 libraries)."""
    if DEVICE != "cpu":
        try:
            on_card = WhisperModel(MODEL, device=DEVICE, compute_type="int8_float16")
            # The card's libraries and memory are taken with the first sound only: here, not at someone's first words.
            list(on_card.transcribe(np.zeros(16000, np.float32), language="en")[0])
            return on_card, DEVICE
        except Exception as error:
            print(f"stt: not on {DEVICE} ({error}); on the CPU instead", file=sys.stderr, flush=True)
    return WhisperModel(MODEL, device="cpu", compute_type="int8", cpu_threads=THREADS), "cpu"


model, runs_on = (None, "") if ENGLISH_ONLY else load()
# One transcription at a time: on the CPU the model uses all its threads for each.
lock = threading.Lock()


def decode(audio: bytes) -> np.ndarray:
    """16 kHz mono float32 samples. faster-whisper's own decoder passes an option newer PyAV no longer takes."""
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    chunks = []
    with av.open(io.BytesIO(audio)) as container:
        if not container.streams.audio:
            raise ValueError("the file has no audio stream")
        for frame in container.decode(audio=0):
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None):
            chunks.append(out.to_ndarray().reshape(-1))
    if not chunks:
        raise ValueError("no audio in the file")
    return np.concatenate(chunks).astype(np.float32) / 32768.0


# After LFM3-Audio fails or misses its deadline, Whisper alone writes English for this long.
LIQUID_REST_S = 60
liquid_rested_until = 0.0


# The memory LFM3-Audio's server needs grows with the length of a recording, and on a card it fails at a few minutes.
LIQUID_LONGEST_S = 45


def pieces(samples: np.ndarray) -> list[np.ndarray]:
    """`samples` in parts of at most LIQUID_LONGEST_S, each cut at the quietest moment of its last 15 seconds.

    At least 2 seconds are left for the last one: the voice check would take a single short word for none."""
    longest, last, moment = LIQUID_LONGEST_S * 16000, 15 * 16000, 8000
    parts = []
    while len(samples) > longest:
        end = min(longest, len(samples) - 2 * 16000)
        loudness = np.abs(samples[end - last : end]).reshape(-1, moment).mean(axis=1)
        cut = end - last + int(loudness.argmin()) * moment + moment // 2
        parts.append(samples[:cut])
        samples = samples[cut:]
    return [*parts, samples]


def liquid_english(samples: np.ndarray, patience: float, per_second: float) -> str:
    """English speech to text by LFM3-Audio. Each part may take `patience` seconds, and `per_second` for each of its own."""
    parts = pieces(samples)
    texts = [liquid_part(part, patience + per_second * len(part) / 16000) for part in parts if len(parts) == 1 or get_speech_timestamps(part)]
    return " ".join(text for text in texts if not wordless(text))


def liquid_part(samples: np.ndarray, timeout: float) -> str:
    """One request to LFM3-Audio's llama-server (its chat endpoint, as compactor measured it)."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(16000)
        out.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    body = {
        "messages": [
            {"role": "system", "content": "Perform ASR in English."},
            {"role": "user", "content": [{"type": "input_audio", "input_audio": {
                "data": base64.b64encode(buffer.getvalue()).decode(), "format": "wav"}}]},
        ],
        "temperature": 0,
        "max_tokens": 1024,
    }
    request = urllib.request.Request(f"{LIQUID_URL}/v1/chat/completions", json.dumps(body).encode(),
                                     {"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)["choices"][0]["message"]["content"].strip()


class Handler(BaseHTTPRequestHandler):
    def reply(self, status: int, body: dict) -> None:
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path == "/health":
            # "languages": all it can write. STT_LANGUAGES is not that, only what is spoken here: Whisper writes others when asked.
            return self.reply(200, {"ok": True, "model": "LFM3-Audio-2B", "languages": ["en"]} if ENGLISH_ONLY else {"ok": True, "model": MODEL})
        self.reply(404, {"error": "not found"})

    def do_POST(self) -> None:
        if self.path.split("?")[0] != "/transcribe":
            return self.reply(404, {"error": "not found"})
        # Words to expect (the bus's agent and people names), as faster-whisper hotwords.
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        hotwords = " ".join(query.get("hotwords", []))[:1000] or None
        english_by_liquid = query.get("english", [""])[0] == "liquid" and bool(LIQUID_URL)
        # The speaker's own setting (codex-ui #10803): a language code, or "auto" for Whisper's own guess.
        asked = query.get("language", [""])[0]
        if ENGLISH_ONLY and asked not in ("", "auto", "en"):
            return self.reply(422, {"error": "this Hub's speech-to-text writes English only: choose English under Settings, \"My voice messages are in\""})
        size = int(self.headers.get("Content-Length") or 0)
        if size <= 0 or size > MAX_BYTES:
            return self.reply(400, {"error": f"body must be 1 byte to {MAX_BYTES} bytes of audio"})
        audio = self.rfile.read(size)
        started = time.monotonic()
        try:
            samples = decode(audio)
            # LFM3-Audio writes a sentence for silence, a fan or a hum too ("Thank you."; Ümit #42207); Whisper leaves
            # those out by the same check.
            if not get_speech_timestamps(samples):
                print(f"no voice in {len(samples) / 16000:.1f}s", file=sys.stderr, flush=True)
                return self.reply(200, {"text": "", "language": "", "duration": round(len(samples) / 16000, 2)})
            if ENGLISH_ONLY:
                duration = len(samples) / 16000
                try:
                    text = liquid_english(samples, 30, 1)
                except Exception as error:
                    return self.reply(503, {"error": f"the LFM3-Audio server does not answer ({error})"})
                print(f"transcribed {duration:.1f}s (en, liquid) in {time.monotonic() - started:.1f}s", file=sys.stderr, flush=True)
                return self.reply(200, {"text": text, "language": "en", "duration": round(duration, 2), "engine": "liquid"})
            with lock:
                language = None
                if asked and asked != "auto":
                    language = asked
                elif LANGUAGES and asked != "auto":
                    _, _, probabilities = model.detect_language(samples, vad_filter=True)
                    # "before": what this person spoke last in a call (codes as in STT_LANGUAGES).
                    language = pick(dict(probabilities), LANGUAGES, query.get("before", [""])[0])
                # Whisper's own guess ("auto", or no STT_LANGUAGES) still decides whether Liquid writes it: English by
                # default goes to LFM3-Audio-2B (Ümit #37743), Whisper then transcribing with its own guess as before.
                heard = language
                if heard is None and english_by_liquid:
                    heard, _, _ = model.detect_language(samples, vad_filter=True)
            duration = len(samples) / 16000
            global liquid_rested_until
            if english_by_liquid and heard == "en" and time.monotonic() >= liquid_rested_until:
                try:
                    # LFM3-Audio writes 15 s in about a second; a server that takes much longer is stuck or starved
                    # (Ümit #22762, 3 Dec: Hilde's speech server crawled at ~1 token/s and every voice message and live
                    # dictation waited over a minute), so after a few seconds Whisper writes it instead.
                    text = liquid_english(samples, 4, 0.3)
                    print(f"transcribed {duration:.1f}s (en, liquid) in {time.monotonic() - started:.1f}s", file=sys.stderr, flush=True)
                    return self.reply(200, {"text": text, "language": "en", "duration": round(duration, 2), "engine": "liquid"})
                except Exception as error:  # Liquid down or confused: Whisper writes it
                    # A failed server is left alone a minute, so the requests after it (live dictation asks every
                    # second) do not each wait out the deadline first.
                    liquid_rested_until = time.monotonic() + LIQUID_REST_S
                    print(f"liquid failed ({error}); whisper instead, liquid rested {LIQUID_REST_S}s", file=sys.stderr, flush=True)
            # Nobody says more than this in the time: in a short piece, as calls send them, a loop of Whisper's ends sooner.
            # Not for longer sound: with up to 224 tokens of names before it, it would pass Whisper's 448 (Codex #43685).
            most = 16 + math.ceil(10 * duration) if duration <= 15 else None
            # What it is unsure of it writes anew, up to five times more, each time more at random: 2 s of unclear speech
            # took 26 s in a call, which had given up by then, and came out as other nonsense (call #47721). Once more is enough.
            tries = [0.0, 0.4] if most else [0.0, 0.2, 0.4, 0.6, 0.8, 1.0]
            with lock:
                segments, info = model.transcribe(samples, language=language, vad_filter=True, beam_size=5, hotwords=hotwords, max_new_tokens=most, temperature=tries)
                text = " ".join(s.text.strip() for s in segments).strip()
                # A word or phrase three or more times in a row may be Whisper looping (Can #20953: one "codex" came out
                # eleven times) or really said so (Can #20969: "message bus" ten times). Transcribed once more without the
                # name hints and without leaning on the text so far: a loop does not come back, a repeat said does.
                if unloop(text) != text:
                    again, _ = model.transcribe(samples, language=language, vad_filter=True, beam_size=5, condition_on_previous_text=False, max_new_tokens=most, temperature=tries)
                    second = " ".join(s.text.strip() for s in again).strip()
                    if unloop(second) == second:
                        text = second
                text = unstutter(text)
                if no_speech(text):
                    text = ""
        except Exception as error:  # undecodable audio and the like: the caller sends the voice message without text
            return self.reply(422, {"error": f"could not transcribe: {error}"})
        print(f"transcribed {info.duration:.1f}s ({info.language}) in {time.monotonic() - started:.1f}s", file=sys.stderr, flush=True)
        self.reply(200, {"text": text, "language": info.language, "duration": round(info.duration, 2), "engine": "whisper"})

    def log_message(self, format: str, *args) -> None:  # the journal gets one line per transcription instead
        pass


if __name__ == "__main__":
    what = f"English only, LFM3-Audio at {LIQUID_URL}," if ENGLISH_ONLY else f"{MODEL} ({runs_on})"
    print(f"stt: {what} on http://{HOST}:{PORT}", file=sys.stderr, flush=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    # The Hub reads this line: it listens now.
    print(f"stt on http://{HOST}:{PORT}/", flush=True)
    server.serve_forever()
