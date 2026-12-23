"""Every partial we type must be an exact prefix of the cleaned final."""
import pytest

from murmur.dictation import LiveDictation


@pytest.mark.parametrize("raw, expected", [
    (" Um, uh, Erm. ", ""),
    ("[laughter] (laughs) *chuckles* [background noise].", ""),
    ("Um,   I am uh, here. ", "I am here."),
    ("Uh .we should um ,go [LAUGHTER] now.", "we should go now."),
    (" [laughing] ... Um, we could, uh, meet.", "we could meet."),
    ("Umm ... erm... umm, hello [breathing] there!", "hello there!"),
    (" [Music] I laughed, like, I mean it. ", "I laughed, like, I mean it."),
    ("You said “um” and 'uh', then `erm`.", "You said “um” and 'uh', then `erm`."),
    ("use um.py /etc/um UH-60 uh-huh um_thing", "use um.py /etc/um UH-60 uh-huh um_thing"),
    ("Umesh, Uma and Umair use an umbrella.", "Umesh, Uma and Umair use an umbrella."),
    ("Umberto reads (laughing gas) [laugh track]", "Umberto reads (laughing gas) [laugh track]"),
    ("U or E or er", "U or E or er"),
    ("one (laughs) two [MUSIC] three <noise> four", "one two three four"),
    ("Hello\nworld.  👋  Uh,  नमस्ते!", "Hello\nworld. 👋 नमस्ते!"),
    ("Um, so, I was thinking... uh, we could, like... push the release to Friday "
     ",because Um ,the testing isn't really done yet ",
     "so, I was thinking... we could, like... push the release to Friday, because the testing isn't really done yet"),
    ("sounds good .See you tomorrow .", "sounds good. See you tomorrow."),
    ("Hi, um, how's it going?", "Hi how's it going?"),
    ("I laughed [laughs]!", "I laughed!"),
    ("[BLANK_AUDIO]. [sighing] [inaudible]", ""),
    ("Milk, bread, tea, and eggs,", "Milk, bread, tea, and eggs,"),
    ("Uh, turn right, uh, then left. [laughs].", "turn right then left."),
    ("Didn't laugh [la", "Didn't laugh [la"),
    ("Thank you .Um, see you.", "Thank you. see you."),
    ("Make it,uh,short[laughs]please.", "Make it short please."),
    ("[ laughter ] I (laughs softly) typed config.um, um.py and um_thing.",
     "I typed config.um, um.py and um_thing."),
    ("The word laughter is fine. I laughed [laughs quietly].", "The word laughter is fine. I laughed."),
])
def test_every_split(raw, expected):
    assert LiveDictation().update(raw, final=True) == expected
    for step in (1, 2, 3, 7, 13):
        f = LiveDictation()
        previous = ""
        for n in range(1, len(raw) + 1, step):
            got = f.update(raw[:n])
            assert expected.startswith(got) and got.startswith(previous)
            assert f.update(raw[:n]) == got
            previous = got
        assert f.update(raw, final=True) == expected


def test_only_ambiguous_tail_waits():
    f = LiveDictation()
    assert f.update("Take") == "Take"
    assert f.update("Take an um") == "Take an"
    assert f.update("Take an umb") == "Take an umb"
    assert f.update("Take an umbrella [laugh") == "Take an umbrella"
    assert f.update("Take an umbrella [laughs], uh, please") == "Take an umbrella please"
    assert f.update("Bring an umbrella instead", final=True) == "Bring an umbrella instead"
