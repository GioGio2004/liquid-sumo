"""Procedural, tileable textures for the arena and the wrestlers.

    python art/build_textures.py [name ...]        (needs numpy and Pillow)

Everything is generated, so there is nothing to license. Colour maps are sRGB,
and the *-detail maps pack a tangent-space normal in RG, height in B.
"""

import os
import sys
from concurrent.futures import ProcessPoolExecutor

import numpy as np
from PIL import Image

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public", "textures")


# ── tileable building blocks ─────────────────────────────────────────────────

def spectrum(n, seed, lo, hi, power, stretch=(1, 1)):
    """Gaussian noise band-limited to lo..hi cycles per tile, falling as f^-power."""
    rng = np.random.default_rng(seed)
    f = np.fft.fft2(rng.standard_normal((n, n)))
    fy = np.fft.fftfreq(n, 1 / n)[:, None] * stretch[1]
    fx = np.fft.fftfreq(n, 1 / n)[None, :] * stretch[0]
    r = np.hypot(fx, fy)
    gain = np.where(r > 0, np.maximum(r, 1e-6) ** -power, 0)
    gain *= 1 / (1 + (lo / np.maximum(r, 1e-6)) ** 8) / (1 + (r / hi) ** 8)
    out = np.real(np.fft.ifft2(f * gain))
    return out / out.std()


def cells(n, count, seed, jitter=1.0):
    """Tileable Worley noise: distances to the two nearest points, and the nearest's id."""
    rng = np.random.default_rng(seed)
    pts = (rng.random((count, count, 2)) - 0.5) * jitter + 0.5
    v, u = np.meshgrid((np.arange(n) + 0.5) / n * count, (np.arange(n) + 0.5) / n * count, indexing="ij")
    ci, cj = np.floor(v).astype(int), np.floor(u).astype(int)
    f1, f2, who = np.full((n, n), 9.0), np.full((n, n), 9.0), np.zeros((n, n), int)
    for di in range(-1, 2):
        for dj in range(-1, 2):
            i, j = ci + di, cj + dj
            p = pts[i % count, j % count]
            d = np.hypot(i + p[..., 0] - v, j + p[..., 1] - u)
            closer = d < f1
            f2 = np.where(closer, f1, np.minimum(f2, d))
            who = np.where(closer, (i % count) * count + j % count, who)
            f1 = np.where(closer, d, f1)
    return f1, f2, who


def step(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def warp(img, dx, dy):
    n = img.shape[0]
    y, x = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
    return img[(y + dy).round().astype(int) % n, (x + dx).round().astype(int) % n]


def unit_range(h):
    lo, hi = np.percentile(h, 0.3), np.percentile(h, 99.7)
    return np.clip((h - lo) / (hi - lo), 0, 1)


def detail(h, strength):
    """Pack the normal of height field `h` (0..1) and the height itself."""
    gx = (np.roll(h, -1, 1) - np.roll(h, 1, 1)) * 0.5 * strength
    gy = (np.roll(h, -1, 0) - np.roll(h, 1, 0)) * 0.5 * strength
    inv = 1 / np.sqrt(gx * gx + gy * gy + 1)
    return np.stack([0.5 - 0.5 * gx * inv, 0.5 - 0.5 * gy * inv, h], -1)


def mix(a, b, t):
    return np.asarray(a) * (1 - t[..., None]) + np.asarray(b) * t[..., None]


def srgb(hex_colour):
    return np.array([int(hex_colour[i:i + 2], 16) for i in (1, 3, 5)]) / 255


def save(name, rgb, quality=88):
    os.makedirs(OUT, exist_ok=True)
    data = (np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8)
    path = os.path.join(OUT, name + ".webp")
    Image.fromarray(data).save(path, "WEBP", quality=quality, method=5)
    print(f"{name}: {data.shape[1]}px, {os.path.getsize(path) // 1024} KB")


# ── materials ────────────────────────────────────────────────────────────────

def clay():
    """Dohyo clay: pounded flat, gritty, hairline cracks, brushed sand on top."""
    n = 1024
    swell = spectrum(n, 1, 1, 10, 1.4)
    trowel = spectrum(n, 2, 3, 60, 1.1, stretch=(0.35, 1.6))
    grit = spectrum(n, 3, 60, 420, 0.4)
    wx, wy = spectrum(n, 4, 2, 30, 1.2) * 9, spectrum(n, 5, 2, 30, 1.2) * 9
    f1, f2, who = cells(n, 7, 6)
    crack = 1 - step(0.0, 0.035, warp(f2 - f1, wx, wy))
    g1, g2, _ = cells(n, 19, 7)
    fine = 1 - step(0.0, 0.05, warp(g2 - g1, wx * 0.6, wy * 0.6))
    crack = crack * step(-0.5, 0.9, spectrum(n, 8, 1, 6, 1.0))
    fine = fine * step(0.3, 1.5, spectrum(n, 9, 1, 8, 1.0)) * 0.6
    p1, _, pid = cells(n, 46, 10)
    rng = np.random.default_rng(11)
    size = rng.random(46 * 46) ** 5 * 0.42
    pebble = np.clip(1 - p1 / np.maximum(size[pid], 1e-3), 0, 1) ** 0.6 * (size[pid] > 0.09)
    sand = step(0.35, 1.7, spectrum(n, 12, 2, 24, 1.0) + 0.35 * grit)
    h = 0.50 + 0.055 * swell + 0.035 * trowel + 0.022 * grit * (0.6 + sand) + 0.16 * pebble - 0.34 * crack - 0.2 * fine
    h = np.clip(h, 0, 1)
    # Neutral around 1: the game multiplies it with each tile's own earth tone.
    tone = 0.80 + 0.040 * swell + 0.030 * trowel + 0.028 * grit + 0.10 * sand - 0.42 * crack - 0.24 * fine
    colour = tone[..., None] * mix((1.0, 0.955, 0.90), (1.0, 0.985, 0.95), sand)
    stones = mix((0.62, 0.57, 0.53), (0.95, 0.90, 0.84), rng.random(46 * 46)[pid])
    colour = mix(colour, stones, step(0.05, 0.35, pebble))
    damp = step(0.9, 2.2, spectrum(n, 13, 1, 5, 1.2))
    save("clay-color", colour * (1 - 0.16 * damp)[..., None])
    save("clay-detail", detail(h, 17), 92)


def rock():
    """Weathered basalt and packed earth for the underside of the island."""
    n = 1024
    wx, wy = spectrum(n, 21, 1, 20, 1.3) * 22, spectrum(n, 22, 1, 20, 1.3) * 22
    f1, f2, who = cells(n, 5, 23)
    g1, g2, gid = cells(n, 14, 24)
    facets = np.random.default_rng(25).random(25)[who]
    chips = np.random.default_rng(26).random(196)[gid]
    h = 0.5 * warp(facets, wx, wy) + 0.25 * warp(chips, wx, wy)
    h += 0.35 * step(0, 0.2, warp(f2 - f1, wx, wy)) + 0.16 * step(0, 0.16, warp(g2 - g1, wx, wy))
    strata = np.sin((np.arange(n)[:, None] / n * 9 + 0.35 * spectrum(n, 27, 1, 8, 1.4)) * 2 * np.pi)
    h = unit_range(h + 0.10 * strata + 0.10 * spectrum(n, 28, 6, 300, 1.0))
    tone = 0.52 + 0.42 * h + 0.05 * spectrum(n, 29, 30, 400, 0.5)
    lichen = step(1.1, 2.0, spectrum(n, 30, 2, 40, 0.9))
    save("rock-color", mix(tone[..., None] * np.array([1.0, 0.98, 0.95]), (0.86, 0.90, 0.78), lichen * 0.35))
    save("rock-detail", detail(h, 26), 90)


def straw():
    """Rice straw: long fibres along U, some loose and crossing."""
    n = 512
    fibres = spectrum(n, 41, 2, 220, 0.25, stretch=(9, 1))
    loose = spectrum(n, 42, 2, 120, 0.4, stretch=(4, 0.9))
    skew = np.stack([np.roll(loose[:, i], i // 3 * 3) for i in range(n)], 1)
    h = unit_range(fibres + 0.35 * np.maximum(skew, 0) * step(-0.4, 1.2, spectrum(n, 43, 1, 6, 1.0)))
    husk = step(0.8, 2.0, spectrum(n, 44, 3, 60, 0.6, stretch=(4, 1)))
    colour = mix((0.50, 0.41, 0.28), (1.0, 0.95, 0.80), h ** 0.8)
    save("straw-color", mix(colour, (0.72, 0.52, 0.30), husk * 0.45))
    save("straw-detail", detail(h, 9), 90)


def cloth():
    """Heavy canvas weave for the mawashi: over-under yarns with slubs."""
    n, yarns = 512, 32
    v, u = np.meshgrid(np.arange(n) / n * yarns, np.arange(n) / n * yarns, indexing="ij")
    u = u + 0.10 * spectrum(n, 51, 1, 12, 1.0)
    v = v + 0.10 * spectrum(n, 52, 1, 12, 1.0)
    i, j = np.floor(u).astype(int), np.floor(v).astype(int)
    over = (i + j) % 2 == 0
    across, down = np.abs(np.sin(np.pi * u)), np.abs(np.sin(np.pi * v))
    h = np.where(over, across ** 0.7 * (0.55 + 0.45 * down), down ** 0.7 * (0.55 + 0.45 * across))
    slub = np.where(over, np.random.default_rng(53).random(yarns)[i % yarns], np.random.default_rng(54).random(yarns)[j % yarns])
    fuzz = spectrum(n, 55, 40, 250, 0.3)
    h = np.clip(0.12 + 0.72 * h + 0.10 * slub + 0.03 * fuzz, 0, 1)
    tone = 0.52 + 0.46 * h + 0.10 * (slub - 0.5) + 0.02 * fuzz
    # Alpha-free pack: normal in RG, brightness of the cloth in B.
    packed = detail(h, 5)
    packed[..., 2] = np.clip(tone, 0, 1)
    save("cloth-detail", packed, 90)


def ripple():
    """Slow swell and small capillary waves on the liquid skin."""
    n = 512
    h = spectrum(n, 61, 2, 9, 1.6) + 0.30 * spectrum(n, 62, 7, 26, 1.4)
    ridged = 1 - np.abs(spectrum(n, 63, 2, 12, 1.6)) * 0.8
    save("ripple-detail", detail(unit_range(h + 0.5 * ridged), 20), 92)


ALL = {f.__name__: f for f in (clay, rock, straw, cloth, ripple)}


def run(name):
    ALL[name]()


if __name__ == "__main__":
    names = sys.argv[1:] or list(ALL)
    with ProcessPoolExecutor(min(4, len(names))) as pool:
        list(pool.map(run, names))
