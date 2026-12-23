#!/usr/bin/env python3
"""Compose the ui-gallery screenshots into contact sheets (1x + nearest-neighbour zoom).

usage: compose.py RUN_DIR DEST_DIR [--tag TAG]
  RUN_DIR  devtools/runs/ui-gallery[-TAG] (gallery*.json + shots/*.png)
  DEST_DIR research/ui-screenshots
Writes DEST/states.png, DEST/motion.png, DEST/menu-*.png (copies) and DEST/state-*.png (1x crops).
"""
import json
import pathlib
import re
import shutil
import sys

from PIL import Image, ImageDraw, ImageFont

FONT = '/usr/share/fonts/opentype/inter/Inter-Regular.otf'
FONT_B = '/usr/share/fonts/opentype/inter/Inter-SemiBold.otf'
BG = (245, 245, 247)
INK = (29, 29, 31)
SUB = (110, 110, 115)


def font(size, bold=False):
    try:
        return ImageFont.truetype(FONT_B if bold else FONT, size)
    except OSError:
        return ImageFont.load_default()


def zoom(img, k):
    return img.resize((img.width * k, img.height * k), Image.NEAREST)


def states_sheet(shots, dest, title, tag=''):
    pre = re.escape(f'{tag}-') if tag else ''
    rows = [s for s in shots if re.match(rf'^{pre}\d\d-', pathlib.Path(s['path']).name)]
    if not rows:
        return None
    pad, zoom_k = 16, 4
    items = []
    for s in rows:
        img = Image.open(s['path']).convert('RGB')
        if img.width > 400:      # full-panel context shots: show the left 400 px only
            img = img.crop((0, 0, 400, img.height))
        crop_w = min(img.width, int(s.get('ix', 0) + s.get('iw', 120) + 14))
        z = zoom(img.crop((0, 0, max(60, crop_w), img.height)), zoom_k)
        name = re.sub(rf'^{pre}\d\d-', '', pathlib.Path(s['path']).stem)
        items.append((name, img, z, s))
    lab_w = 200
    w = pad + lab_w + max(i[1].width for i in items) + pad + max(i[2].width for i in items) + pad
    row_h = max(i[2].height for i in items) + 12
    h = 56 + len(items) * row_h + pad
    sheet = Image.new('RGB', (w, h), BG)
    d = ImageDraw.Draw(sheet)
    d.text((pad, 14), title, fill=INK, font=font(17, True))
    d.text((pad, 36), '1x screenshot from the isolated headless shell (left), nearest-neighbour x4 (right)',
           fill=SUB, font=font(12))
    y = 56
    x1 = pad + lab_w
    x2 = x1 + max(i[1].width for i in items) + pad
    for name, img, z, s in items:
        d.text((pad, y + (row_h - 12) // 2 - 8), name, fill=INK, font=font(13, True))
        cw = s.get('capsuleW')
        if isinstance(cw, (int, float)):
            d.text((pad, y + (row_h - 12) // 2 + 8), f"capsule {cw:.1f} px · {s.get('state', '')}", fill=SUB, font=font(11))
        sheet.paste(img, (x1, y + (z.height - img.height) // 2))
        sheet.paste(z, (x2, y))
        y += row_h
    sheet.save(dest)
    return dest


def motion_sheet(shots, dest):
    groups = {}
    for s in shots:
        m = re.match(r'^(?:[\w]+-)?(m\d)-([a-z]+)-(\d{4})$', pathlib.Path(s['path']).stem)
        if m:
            groups.setdefault((m.group(1), m.group(2)), []).append((int(m.group(3)), s))
    if not groups:
        return None
    pad, k = 14, 3
    strips = []
    for (gid, name), frames in sorted(groups.items()):
        frames.sort()
        tiles = []
        for ms, s in frames:
            img = Image.open(s['path']).convert('RGB')
            ix, iw = int(s.get('ix', 40)), int(s.get('iw', 80))
            x0 = max(0, ix - 6)
            x1 = min(img.width, ix + max(iw, 84) + 8)
            tiles.append((ms, zoom(img.crop((x0, 0, x1, img.height)), k)))
        strips.append((f'{gid} {name}', tiles))
    tile_w = max(t.width for _, ts in strips for _, t in ts)
    tile_h = max(t.height for _, ts in strips for _, t in ts)
    cols = max(len(ts) for _, ts in strips)
    w = pad + 110 + cols * (tile_w + 8) + pad
    h = 50 + len(strips) * (tile_h + 30) + pad
    sheet = Image.new('RGB', (w, h), BG)
    d = ImageDraw.Draw(sheet)
    d.text((pad, 14), 'Murmur capsule — motion filmstrips (x3 nearest; label = ms after the transition)',
           fill=INK, font=font(16, True))
    y = 50
    for name, tiles in strips:
        d.text((pad, y + tile_h // 2 - 8), name, fill=INK, font=font(13, True))
        x = pad + 110
        for ms, t in tiles:
            sheet.paste(t, (x, y))
            d.text((x, y + tile_h + 2), f'{ms} ms', fill=SUB, font=font(11))
            x += tile_w + 8
        y += tile_h + 30
    sheet.save(dest)
    return dest


def main():
    run = pathlib.Path(sys.argv[1])
    dest = pathlib.Path(sys.argv[2])
    tag = sys.argv[sys.argv.index('--tag') + 1] if '--tag' in sys.argv else ''
    dest.mkdir(parents=True, exist_ok=True)
    js = sorted(run.glob('gallery*.json'))
    if not js:
        print('no gallery json', file=sys.stderr)
        return 1
    res = json.loads(js[-1].read_text())
    shots = [s for s in res.get('shots', []) if pathlib.Path(s['path']).exists()]
    pre = f'{tag}-' if tag else ''
    out = []
    p = states_sheet(shots, dest / f'{pre}states.png', 'Murmur capsule — every state (WhiteSur-Dark-solid, 28 px panel, Inter)', tag)
    out.append(p)
    out.append(motion_sheet(shots, dest / f'{pre}motion.png'))
    for s in shots:
        src = pathlib.Path(s['path'])
        stem = re.sub(r'^\w+?-(?=menu-|\d\d-)', '', src.stem) if tag else src.stem
        if stem.startswith('menu-') or re.match(r'\d\d-', stem):
            name = stem if stem.startswith('menu-') else f'state-{stem}'
            shutil.copyfile(src, dest / f'{pre}{name}.png')
            out.append(dest / f'{pre}{name}.png')
    print('\n'.join(str(o) for o in out if o))
    return 0


if __name__ == '__main__':
    sys.exit(main())
