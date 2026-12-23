"""What a small picture looks like, as a line of text, and how alike two are.

Used on both sides of kyto's emoji search, so they always agree: the host's
index of every workspace emoji (tooling/host/index-emoji.py) and the sandbox,
for the picture someone asks about (lib/ai/tools/match-emoji.ts).
"""

import io
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

SIDE = 32
KEY = (255, 0, 254)
NEAR = 40


def opened(data: bytes) -> Image.Image:
    picture = Image.open(io.BytesIO(data))
    picture.seek(0)
    return picture.convert("RGBA")


def readings(data: bytes) -> list[Image.Image]:
    """The picture as it is and, for one on a plain background (a screenshot of
    an emoji), with that background taken out."""
    picture = opened(data)
    picture.thumbnail((256, 256))
    right, bottom = picture.width - 1, picture.height - 1
    corners = [(0, 0), (right, 0), (0, bottom), (right, bottom)]
    seen = [picture.getpixel(corner) for corner in corners]
    if any(p[3] < 255 or max(abs(a - b) for a, b in zip(p, seen[0])) > NEAR for p in seen):
        return [picture]
    filled = picture.convert("RGB")
    for corner in corners:
        ImageDraw.floodfill(filled, corner, KEY, thresh=NEAR)
    changed = ImageChops.difference(filled, Image.new("RGB", filled.size, KEY))
    cut = picture.copy()
    cut.putalpha(changed.convert("L").point(lambda v: 255 if v else 0))
    return [picture, cut] if cut.getchannel("A").getbbox() else [picture]


def flat(picture: Image.Image, background: int) -> Image.Image:
    """On a plain background, cut to what is actually drawn."""
    box = picture.getchannel("A").point(lambda a: 255 if a > 16 else 0).getbbox()
    if box:
        picture = picture.crop(box)
    base = Image.new("RGBA", picture.size, (background,) * 3 + (255,))
    base.alpha_composite(picture)
    return base.convert("RGB")


def edges(picture: Image.Image) -> str:
    """64 bits: whether each spot is brighter than the one to its right."""
    small = picture.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    pixels = list(small.getdata())
    bits = 0
    for row in range(8):
        for column in range(8):
            at = row * 9 + column
            bits = bits << 1 | (pixels[at] > pixels[at + 1])
    return f"{bits:016x}"


def describe(source: Image.Image) -> str:
    """16 hex digits of edges, then a 3x3 grid of average colours (54 digits)."""
    picture = flat(source, 255)
    colours = picture.resize((3, 3), Image.Resampling.BOX)
    return edges(picture) + bytes(v for p in colours.getdata() for v in p).hex()


def difference(one: Image.Image, other: Image.Image) -> float:
    """0 for the same picture, about 0.3 for unrelated ones."""
    total = 0.0
    for background in (255, 0):
        a, b = (
            flat(picture, background).resize((SIDE, SIDE), Image.Resampling.LANCZOS)
            for picture in (one, other)
        )
        total += sum(
            (x - y) ** 2 for x, y in zip(a.tobytes(), b.tobytes(), strict=True)
        )
    return (total / (2 * SIDE * SIDE * 3)) ** 0.5 / 255


if __name__ == "__main__":
    wanted = readings(Path(sys.argv[1]).read_bytes())
    if len(sys.argv) == 2:
        for reading in wanted:
            print(describe(reading))
    for name in sys.argv[2:]:
        try:
            emoji = opened(Path(name).read_bytes())
        except (OSError, ValueError):
            continue
        print(Path(name).name, round(min(difference(one, emoji) for one in wanted), 4))
