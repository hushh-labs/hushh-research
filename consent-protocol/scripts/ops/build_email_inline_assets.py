"""Build compact, transparent 2x Retina PNG assets for inline MIME CID emails.

Reads the source brand artwork from ``hushh-webapp/public/brand/`` and writes
optimized RGBA PNGs into ``consent-protocol/hushh_mcp/data/email-assets/`` so
every outgoing One email embeds only the exact images it uses via RFC 2387
``multipart/related`` ``cid:`` parts (~20-35 KB total, 0ms instant load, and
zero white-box halos in Gmail/Apple/Outlook Dark Mode).
"""

from __future__ import annotations

from collections import deque
from pathlib import Path

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
SOURCE_BRAND_DIR = REPO_ROOT / "hushh-webapp" / "public" / "brand"
SOURCE_WELCOME_DIR = SOURCE_BRAND_DIR / "welcome"
OUTPUT_DIR = REPO_ROOT / "consent-protocol" / "hushh_mcp" / "data" / "email-assets"

EYEBROW_ICONS: tuple[str, ...] = (
    "icon-calendar.png",
    "icon-career.png",
    "icon-connect.png",
    "icon-consent.png",
    "icon-files.png",
    "icon-finance.png",
    "icon-location.png",
    "icon-mail.png",
    "icon-memory.png",
    "icon-wallet.png",
)

INLINE_POSES: tuple[str, ...] = (
    "pose-01-wave.png",
    "pose-02-sincere.png",
    "pose-03-listening.png",
    "pose-04-typing.png",
    "pose-05-tablet.png",
    "pose-06-open.png",
)

ORBIT_POSES: tuple[str, ...] = (
    "pose-01-orbit-welcome.png",
    "pose-06-orbit-highlights.png",
)


def _strip_background(
    im: Image.Image,
    *,
    tol: int = 24,
    feather: int = 22,
    clear_all_matching: bool = False,
    clear_orbit_ring: bool = False,
) -> Image.Image:
    rgba = im.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    if px is None:
        return rgba

    corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
    opaque_corners = [c for c in corners if c[3] > 200]
    if not opaque_corners:
        return rgba

    bg_r = sum(c[0] for c in opaque_corners) // len(opaque_corners)
    bg_g = sum(c[1] for c in opaque_corners) // len(opaque_corners)
    bg_b = sum(c[2] for c in opaque_corners) // len(opaque_corners)

    # Only strip near-white or very light pastel mattes (e.g. #ffffff, #eff6ff)
    if not (bg_r > 225 and bg_g > 230 and bg_b > 230):
        return rgba

    def dist(c: tuple[int, int, int, int]) -> int:
        return max(abs(c[0] - bg_r), abs(c[1] - bg_g), abs(c[2] - bg_b))

    if clear_all_matching:
        for y in range(h):
            for x in range(w):
                c = px[x, y]
                d = dist(c)
                if d <= tol:
                    px[x, y] = (c[0], c[1], c[2], 0)
                elif d <= tol + feather:
                    alpha = int(255 * (d - tol) / feather)
                    px[x, y] = (c[0], c[1], c[2], min(c[3], alpha))
        return rgba

    visited = [[False] * w for _ in range(h)]
    queue: deque[tuple[int, int]] = deque()
    for x in range(w):
        queue.append((x, 0))
        queue.append((x, h - 1))
    for y in range(h):
        queue.append((0, y))
        queue.append((w - 1, y))

    while queue:
        x, y = queue.popleft()
        if visited[y][x]:
            continue
        visited[y][x] = True
        c = px[x, y]
        d = dist(c)
        if d <= tol:
            px[x, y] = (c[0], c[1], c[2], 0)
            for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                if 0 <= nx < w and 0 <= ny < h and not visited[ny][nx]:
                    queue.append((nx, ny))
        elif d <= tol + feather:
            alpha = int(255 * (d - tol) / feather)
            px[x, y] = (c[0], c[1], c[2], min(c[3], alpha))

    if clear_orbit_ring:
        # Clear enclosed matte fills inside the orbiting line icons while keeping
        # the central yellow/white mascot headphones completely intact.
        cx0, cx1 = int(w * 0.28), int(w * 0.72)
        cy0, cy1 = int(h * 0.20), int(h * 0.95)
        for y in range(h):
            for x in range(w):
                if cx0 <= x <= cx1 and cy0 <= y <= cy1:
                    continue
                c = px[x, y]
                if c[3] > 0:
                    d = dist(c)
                    if d <= tol:
                        px[x, y] = (c[0], c[1], c[2], 0)
                    elif d <= tol + feather:
                        alpha = int(255 * (d - tol) / feather)
                        px[x, y] = (c[0], c[1], c[2], min(c[3], alpha))

    return rgba


def _save_optimized_rgba(im: Image.Image, out_path: Path, *, max_width: int) -> int:
    rgba = im.convert("RGBA")
    if rgba.width > max_width:
        nh = max(1, round(rgba.height * max_width / rgba.width))
        rgba = rgba.resize((max_width, nh), Image.Resampling.LANCZOS)
    # 8-bit palette PNG with full alpha table via FASTOCTREE keeps files ~70-98%
    # smaller while remaining standard RGBA-compatible PNG across all email clients.
    quantized = rgba.quantize(
        colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    quantized.save(out_path, format="PNG", optimize=True)
    return out_path.stat().st_size


def _recolor_mono(im: Image.Image, rgb: tuple[int, int, int]) -> Image.Image:
    rgba = im.convert("RGBA")
    px = rgba.load()
    if px is None:
        return rgba
    for y in range(rgba.height):
        for x in range(rgba.width):
            _r, _g, _b, a = px[x, y]
            if a > 0:
                px[x, y] = (rgb[0], rgb[1], rgb[2], a)
    return rgba


def build_all() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    total_bytes = 0

    # 1. hussh brand mark (72x72 for crisp 2x Retina @ 30-36px)
    with Image.open(SOURCE_BRAND_DIR / "hushh-mark.png") as im:
        sz = _save_optimized_rgba(im, OUTPUT_DIR / "hushh-mark.png", max_width=72)
        total_bytes += sz
        print(f"  hushh-mark.png                -> {sz / 1024:5.1f} KB")

    # 2. 10 subagent eyebrow icons (36x36 crisp RGBA with outer + inner white cleared)
    for name in EYEBROW_ICONS:
        with Image.open(SOURCE_WELCOME_DIR / name) as im:
            cleaned = _strip_background(im, tol=28, feather=18, clear_all_matching=True)
            sz = _save_optimized_rgba(cleaned, OUTPUT_DIR / name, max_width=36)
            total_bytes += sz
            print(f"  {name:29s} -> {sz / 1024:5.1f} KB")

    # 3. 6 inline mascot poses (168px wide for crisp 2x Retina @ 80-84px)
    for name in INLINE_POSES:
        with Image.open(SOURCE_WELCOME_DIR / name) as im:
            cleaned = _strip_background(im, tol=22, feather=24)
            sz = _save_optimized_rgba(cleaned, OUTPUT_DIR / name, max_width=168)
            total_bytes += sz
            print(f"  {name:29s} -> {sz / 1024:5.1f} KB")

    # 4. 2 wide orbit hero illustrations (520px wide for crisp Retina @ 260-300px)
    for name in ORBIT_POSES:
        with Image.open(SOURCE_WELCOME_DIR / name) as im:
            cleaned = _strip_background(im, tol=24, feather=22, clear_orbit_ring=True)
            sz = _save_optimized_rgba(cleaned, OUTPUT_DIR / name, max_width=520)
            total_bytes += sz
            print(f"  {name:29s} -> {sz / 1024:5.1f} KB")

    # 5. Theme-adaptive social icons (32-36px crisp RGBA)
    for name, max_w in (
        ("icon-discord.png", 36),
        ("icon-linkedin.png", 32),
        ("icon-instagram.png", 32),
    ):
        with Image.open(SOURCE_WELCOME_DIR / name) as im:
            sz = _save_optimized_rgba(im, OUTPUT_DIR / name, max_width=max_w)
            total_bytes += sz
            print(f"  {name:29s} -> {sz / 1024:5.1f} KB")

    with Image.open(SOURCE_WELCOME_DIR / "icon-x.png") as im:
        # Dual-contrast slate (#4b5563) stays sharp on Light (#ffffff) AND remains
        # clearly legible even if Gmail Android auto-inverts without firing CSS dark media.
        sz_slate = _save_optimized_rgba(
            _recolor_mono(im, (75, 85, 99)), OUTPUT_DIR / "icon-x-slate.png", max_width=32
        )
        sz_light = _save_optimized_rgba(
            _recolor_mono(im, (241, 239, 233)), OUTPUT_DIR / "icon-x-light.png", max_width=32
        )
        total_bytes += sz_slate + sz_light
        print(f"  icon-x-slate.png              -> {sz_slate / 1024:5.1f} KB")
        print(f"  icon-x-light.png              -> {sz_light / 1024:5.1f} KB")

    print(f"TOTAL 24 INLINE EMAIL ASSETS: {total_bytes / 1024:.1f} KB")


if __name__ == "__main__":
    build_all()
