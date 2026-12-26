"""Which language a short piece of speech is taken for (packages/stt/language.py)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "packages" / "stt"))
from language import pick  # noqa: E402

BOTH = ["tr", "en"]


class PickTests(unittest.TestCase):
    def test_alone_the_usual_one_unless_the_other_is_near_certain(self):
        self.assertEqual(pick({"tr": 0.3, "en": 0.7}, BOTH), "tr")
        self.assertEqual(pick({"tr": 0.05, "en": 0.9}, BOTH), "en")

    def test_someone_who_just_spoke_turkish_is_not_taken_for_english_so_soon(self):
        # Ümit #43497: "yavaş oldu çünkü anlamıyor" came out as "Yabashi oldui chingge amiyo".
        self.assertEqual(pick({"tr": 0.08, "en": 0.9}, BOTH, "tr"), "tr")
        self.assertEqual(pick({"tr": 0.01, "en": 0.98}, BOTH, "tr"), "en")

    def test_someone_who_just_spoke_english_is_believed_sooner(self):
        self.assertEqual(pick({"tr": 0.2, "en": 0.6}, BOTH, "en"), "en")
        self.assertEqual(pick({"tr": 0.7, "en": 0.3}, BOTH, "en"), "tr")

    def test_a_hub_with_one_language_has_that(self):
        self.assertEqual(pick({"tr": 0.1, "en": 0.9}, ["tr"], "en"), "tr")


if __name__ == "__main__":
    unittest.main()
