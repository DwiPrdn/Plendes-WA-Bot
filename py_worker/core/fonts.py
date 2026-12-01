"""
Cross-distro system font resolver.
Works across Ubuntu/Debian (/usr/share/fonts/truetype), Fedora/RHEL (/usr/share/fonts/*),
Arch (/usr/share/fonts/TTF), and Alpine (/usr/share/fonts/dejavu) without hardcoded distro paths.
"""
import os
from typing import Iterable, Optional

_FONT_INDEX: Optional[dict] = None
_FONT_DIRS = (
    "/usr/share/fonts",
    "/usr/local/share/fonts",
    os.path.expanduser("~/.local/share/fonts"),
    os.path.expanduser("~/.fonts"),
)


def _build_index() -> dict:
    global _FONT_INDEX
    if _FONT_INDEX is not None:
        return _FONT_INDEX
    idx = {}
    for root_dir in _FONT_DIRS:
        if not os.path.isdir(root_dir):
            continue
        for dirpath, _, filenames in os.walk(root_dir):
            for fn in filenames:
                low = fn.lower()
                if low.endswith((".ttf", ".otf", ".ttc")) and low not in idx:
                    idx[low] = os.path.join(dirpath, fn)
    _FONT_INDEX = idx
    return idx


def find_font(candidates: Iterable[str]) -> Optional[str]:
    """
    Given an ordered iterable of full paths or font filenames (e.g. 'DejaVuSans-Bold.ttf'),
    return the first matching existing font file on this system.
    """
    idx = _build_index()
    for cand in candidates:
        if not cand:
            continue
        if os.path.isfile(cand):
            return cand
        base = os.path.basename(cand).lower()
        hit = idx.get(base)
        if hit and os.path.isfile(hit):
            return hit
    return None
