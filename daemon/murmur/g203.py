"""G203 onboard-mode check and repair (HID++ 2.0, feature 0x8100 OnboardProfiles).

The side buttons only type Ctrl+V / Ctrl+C (which Murmur's hwdb remap turns into F14 / F15)
while the mouse runs its stored profile ("onboard" mode). Software that drives the mouse, such
as OpenRGB, switches it to "host" mode, where the profile is ignored and the side buttons are
plain Back / Forward. ``set_onboard`` puts it back. It sends one volatile mode command and
never writes the mouse's memory.
"""
from __future__ import annotations

import glob
import os
import select
import time

VENDOR_PRODUCT = "046D:0000C092"   # HID_ID suffix of the Logitech G203 LIGHTSYNC
SW_ID = 0x0B
DEVICE_INDEX = 0xFF                # corded USB device
FEAT_ONBOARD = 0x8100
MODE_ONBOARD, MODE_HOST = 1, 2


def find_hidraw() -> str | None:
    """The G203's HID++ node: its second USB interface (``.../input1``)."""
    for uev in sorted(glob.glob("/sys/class/hidraw/hidraw*/device/uevent")):
        try:
            text = open(uev).read()
        except OSError:
            continue
        if VENDOR_PRODUCT in text.upper() and "/input1" in text:
            return "/dev/" + uev.split("/")[4]
    return None


class _Link:
    def __init__(self, path: str):
        self.fd = os.open(path, os.O_RDWR)

    def close(self) -> None:
        os.close(self.fd)

    def request(self, index: int, function: int, params: bytes = b"") -> bytes:
        func_sw = (function << 4) | SW_ID
        os.write(self.fd, bytes([0x11, DEVICE_INDEX, index, func_sw]) + params.ljust(16, b"\0"))
        end = time.monotonic() + 1.0
        while (left := end - time.monotonic()) > 0:
            ready, _, _ = select.select([self.fd], [], [], left)
            if not ready:
                break
            data = os.read(self.fd, 64)
            if len(data) < 7 or data[0] not in (0x10, 0x11) or data[1] != DEVICE_INDEX:
                continue
            if data[2] == 0xFF and data[3] == index:
                raise RuntimeError(f"HID++ error {data[5]:#x}")
            if data[2] == index and data[3] == func_sw:
                return data[4:]
        raise TimeoutError("no HID++ reply from the mouse")

    def onboard_index(self) -> int:
        index = self.request(0, 0, bytes([FEAT_ONBOARD >> 8, FEAT_ONBOARD & 0xFF]))[0]
        if not index:
            raise RuntimeError("mouse has no onboard-profiles feature")
        return index


def get_mode(path: str | None = None) -> int | None:
    """1 = onboard, 2 = host, None when the mouse is absent."""
    path = path or find_hidraw()
    if path is None:
        return None
    link = _Link(path)
    try:
        return link.request(link.onboard_index(), 2)[0]
    finally:
        link.close()


def set_onboard(path: str | None = None) -> bool:
    """Switch to onboard mode if needed. True when the mode was changed."""
    path = path or find_hidraw()
    if path is None:
        raise FileNotFoundError("Logitech G203 not found")
    link = _Link(path)
    try:
        index = link.onboard_index()
        if link.request(index, 2)[0] == MODE_ONBOARD:
            return False
        link.request(index, 1, bytes([MODE_ONBOARD]))
        time.sleep(0.3)
        if link.request(index, 2)[0] != MODE_ONBOARD:
            raise RuntimeError("mouse stayed in host mode")
        return True
    finally:
        link.close()
