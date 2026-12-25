"""What the speech-to-text service treats as no speech (packages/stt/silence.py)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "packages" / "stt"))
from silence import no_speech, unloop  # noqa: E402


class UnloopTests(unittest.TestCase):
    def test_a_name_looped_many_times_is_one(self):
        # Can #20953: Whisper wrote one spoken "codex" eleven times.
        looped = "This is a mention test, message-bus, codex, codex, codex, codex, codex, @codex, codex."
        self.assertEqual(unloop(looped), "This is a mention test, message-bus, codex.")
        self.assertEqual(unloop("No. No. No. No."), "No.")

    def test_said_twice_stays(self):
        self.assertEqual(unloop("Yes, yes, I agree."), "Yes, yes, I agree.")
        self.assertEqual(unloop("Ship it, ship it."), "Ship it, ship it.")


class NoSpeechTests(unittest.TestCase):
    def test_words_stay(self):
        self.assertFalse(no_speech("Okay, I'm testing it."))
        self.assertFalse(no_speech("Evet"))
        self.assertFalse(no_speech("Altyazı mı bu?"))

    def test_subtitle_credits_are_noise(self):
        self.assertTrue(no_speech("Altyazı M.K."))
        self.assertTrue(no_speech("Altyazı M."))  # the first room call, 24 Dec

    def test_punctuation_alone_is_noise(self):
        self.assertTrue(no_speech(". ."))  # a room call, 25 Dec: it was written down and gave an agent a turn
        self.assertTrue(no_speech("…"))
        self.assertFalse(no_speech("5."))


if __name__ == "__main__":
    unittest.main()
