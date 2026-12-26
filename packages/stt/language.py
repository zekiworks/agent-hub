"""Which language a piece of speech is in, from Whisper's guess for each.

Kept apart from server.py (which loads the model at import) so it can be tested on its own.
"""

# Whisper hears short Turkish pieces as English or Icelandic, so another language than the usual one has to be this
# certain. Measured on 82 pieces of voice messages and read sentences (Ümit #43497): of someone who just spoke Turkish it
# has to be more so, and someone who just spoke English is believed sooner, which found 21 of 24 English pieces, not 16.
ALONE, AFTER_USUAL, AFTER_OTHER = 0.85, 0.95, 0.5


def pick(scores: dict[str, float], languages: list[str], before: str = "") -> str:
    """One of `languages`, the usual one first; `before`: what the same person spoke last, if known."""
    other = max(languages[1:], key=lambda code: scores.get(code, 0.0), default=None)
    if other is None:
        return languages[0]
    needed = AFTER_USUAL if before == languages[0] else AFTER_OTHER if before == other else ALONE
    return other if scores.get(other, 0.0) >= needed else languages[0]
