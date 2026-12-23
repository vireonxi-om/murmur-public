#!/usr/bin/env python3
"""Read-only inspector for a Logitech HID++ 2.0 mouse (built for the G203 LIGHTSYNC).

Reads name, firmware, DPI, report rate, onboard-profile mode and the current profile's
button bindings straight from the mouse. It can only send getter commands: every request
goes through an allowlist of (feature, function) pairs, and no setter or memory-write
function is in that list. Run as root (hidraw is root-only):

    sudo python3 -I devtools/g203_inspect.py /dev/hidraw1
"""
import os
import select
import sys
import time

DEV = sys.argv[1] if len(sys.argv) > 1 else "/dev/hidraw1"
DEVICE_INDEX = 0xFF   # corded USB HID++ 2.0 devices
SW_ID = 0x0B          # arbitrary software id, echoed back in replies

# Getter functions only. Setters (e.g. 0x2201/3, 0x8060/2, 0x8100/1,3,6,7,8,0xB) are excluded.
ALLOWED = {
    (0x0000, 0), (0x0000, 1),            # Root: getFeature, getProtocolVersion
    (0x0001, 0), (0x0001, 1),            # FeatureSet: getCount, getFeatureID
    (0x0003, 0), (0x0003, 1),            # DeviceFwVersion: getEntityCount, getFwInfo
    (0x0005, 0), (0x0005, 1),            # DeviceName: getCount, getDeviceName
    (0x2201, 0), (0x2201, 1), (0x2201, 2),  # AdjustableDPI: count, list, getSensorDpi
    (0x8060, 0), (0x8060, 1),            # ReportRate: list, get
    (0x8100, 0), (0x8100, 2), (0x8100, 4), (0x8100, 5), (0x8100, 0xA),  # OnboardProfiles getters + memoryRead
}

FEATURE_NAMES = {
    0x0000: "Root", 0x0001: "FeatureSet", 0x0002: "FeatureInfo", 0x0003: "DeviceFwVersion",
    0x0005: "DeviceName", 0x0020: "ConfigChange", 0x1D4B: "WirelessDeviceStatus",
    0x1B04: "ReprogControlsV4", 0x2201: "AdjustableDPI", 0x8060: "ReportRate",
    0x8070: "ColorLEDEffects", 0x8071: "RGBEffects", 0x8100: "OnboardProfiles",
    0x8110: "MouseButtonSpy", 0x00C2: "DFUControl", 0x00D0: "DFU", 0x1802: "DeviceReset",
    0x1803: "GPIOAccess", 0x1806: "ConfigDeviceProps", 0x1811: "?", 0x1830: "PowerModes",
    0x1890: "RFTest", 0x18A1: "?", 0x1E00: "EnableHiddenFeatures", 0x1E22: "?",
    0x1EB0: "TDETest", 0x1F1F: "FirmwareProperties", 0x18B1: "?", 0x1891: "?",
}

fd = os.open(DEV, os.O_RDWR)
feature_index = {0x0000: 0}


def request(feature_id, function, params=b""):
    if (feature_id, function) not in ALLOWED:
        raise PermissionError(f"blocked non-getter call {feature_id:#06x}/{function}")
    idx = feature_index[feature_id]
    func_sw = (function << 4) | SW_ID
    os.write(fd, bytes([0x11, DEVICE_INDEX, idx, func_sw]) + params.ljust(16, b"\0"))
    deadline = time.monotonic() + 1.0
    while (left := deadline - time.monotonic()) > 0:
        ready, _, _ = select.select([fd], [], [], left)
        if not ready:
            break
        data = os.read(fd, 64)
        if len(data) < 7 or data[0] not in (0x10, 0x11) or data[1] != DEVICE_INDEX:
            continue
        if data[2] == 0xFF and data[3] == idx and data[4] == func_sw:      # HID++ 2.0 error
            raise RuntimeError(f"HID++ error {data[5]:#x} on {feature_id:#06x}/{function}")
        if data[2] == 0x8F:                                                 # HID++ 1.0 error
            raise RuntimeError(f"HID++1 error {data[5]:#x} on {feature_id:#06x}/{function}")
        if data[2] == idx and data[3] == func_sw:
            return data[4:]
    raise TimeoutError(f"no reply for {feature_id:#06x}/{function}")


def find(feature_id):
    reply = request(0x0000, 0, bytes([feature_id >> 8, feature_id & 0xFF]))
    if reply[0]:
        feature_index[feature_id] = reply[0]
        return True
    return False


def be16(b, o):
    return (b[o] << 8) | b[o + 1]


def le16(b, o):
    return b[o] | (b[o + 1] << 8)


# libratbag hidpp20 onboard-profile specials; 0x0b = second mode (G-Shift) matches the
# user's real G203 (hold the top button to switch the side buttons to a second layer).
SPECIAL = {0x01: "wheel left", 0x02: "wheel right", 0x03: "DPI up", 0x04: "DPI down",
           0x05: "DPI cycle up", 0x06: "DPI default", 0x07: "DPI shift (sniper)",
           0x08: "profile up", 0x09: "profile down", 0x0A: "profile cycle up",
           0x0B: "G-Shift (hold = second layer)", 0x0C: "battery level"}
CONSUMER = {0x0224: "AC Back", 0x0225: "AC Forward", 0x00E9: "Volume Up", 0x00EA: "Volume Down",
            0x00E2: "Mute", 0x00CD: "Play/Pause", 0x00B5: "Next Track", 0x00B6: "Previous Track"}


def describe_binding(b):
    t = b[0]
    if t == 0xFF:
        return "disabled"
    if t == 0x80:
        sub = b[1]
        if sub == 0x01:
            mask = be16(b, 2)
            nums = [str(i + 1) for i in range(16) if mask & (1 << i)]
            names = {"1": "left", "2": "right", "3": "middle", "4": "back (side)", "5": "forward (side)"}
            return "mouse button " + "+".join(f"{n} ({names[n]})" if n in names else n for n in nums)
        if sub == 0x02:
            return f"keyboard key: modifiers={b[2]:#04x} HID usage={b[3]:#04x}"
        if sub == 0x03:
            usage = be16(b, 2)
            return f"consumer key {usage:#06x} ({CONSUMER.get(usage, '?')})"
        return f"HID subtype {sub:#04x} raw={b.hex()}"
    if t == 0x90:
        return f"special: {SPECIAL.get(b[1], hex(b[1]))}"
    if t < 0x80:
        return f"macro at sector {be16(b, 0):#06x} page {be16(b, 2):#06x}"
    return f"unknown raw={b.hex()}"


out = []
try:
    proto = request(0x0000, 1)
    out.append(f"HID++ protocol {proto[0]}.{proto[1]}")
    if find(0x0001):
        count = request(0x0001, 0)[0]
        feats = []
        for i in range(1, count + 1):
            r = request(0x0001, 1, bytes([i]))
            fid = be16(r, 0)
            feats.append(f"{fid:#06x} {FEATURE_NAMES.get(fid, '')}".strip())
        out.append("features: " + ", ".join(feats))
    if find(0x0005):
        length = request(0x0005, 0)[0]
        name = b""
        while len(name) < length:
            name += request(0x0005, 1, bytes([len(name)]))[: length - len(name)]
        out.append(f"name: {name.decode(errors='replace')}")
    if find(0x0003):
        for e in range(request(0x0003, 0)[0]):
            r = request(0x0003, 1, bytes([e]))
            kind = {0: "main app", 1: "bootloader", 2: "hardware", 3: "touchpad", 4: "optical sensor"}.get(r[0], r[0])
            out.append(f"firmware[{e}] {kind}: {r[1:4].decode(errors='replace')} {r[4]:02x}.{r[5]:02x} build {be16(r, 6):04x}")
    if find(0x2201):
        r = request(0x2201, 2, bytes([0]))
        out.append(f"DPI now: {be16(r, 1)} (default {be16(r, 3)})")
        r = request(0x2201, 1, bytes([0]))
        vals, i = [], 1
        while i + 1 < len(r) and be16(r, i):
            v = be16(r, i)
            vals.append(f"step {v & 0x1FFF}" if v >> 13 == 0b111 else str(v))
            i += 2
        out.append("DPI supported: " + ", ".join(vals))
    if find(0x8060):
        rate_ms = request(0x8060, 1)[0]
        out.append(f"report rate: {rate_ms} ms ({1000 // max(rate_ms, 1)} Hz)")
    if find(0x8100):
        d = request(0x8100, 0)
        out.append(f"onboard profiles: memory model {d[0]}, profile format {d[1]}, macro format {d[2]}, "
                   f"profiles {d[3]} (+{d[4]} factory), buttons {d[5]}, sectors {d[6]}, sector size {be16(d, 7)}")
        mode = request(0x8100, 2)[0]
        out.append(f"mode: {mode} ({ {1: 'ONBOARD (mouse uses its stored profile)', 2: 'HOST (software controls it)'}.get(mode, '?') })")
        cur = be16(request(0x8100, 4), 0)
        out.append(f"current profile: {cur:#06x}")
        try:
            out.append(f"current DPI index: {request(0x8100, 0xA)[0]}")
        except Exception as exc:  # optional function
            out.append(f"current DPI index: n/a ({exc})")
        directory = request(0x8100, 5, bytes([0, 0, 0, 0]))
        entries = []
        for o in range(0, 16, 4):
            sec = be16(directory, o)
            if sec == 0xFFFF:
                break
            entries.append((sec, directory[o + 2]))
        out.append("profile directory (user profiles): " + (", ".join(f"sector {s:#06x} enabled={e}" for s, e in entries) or "EMPTY (never saved by software)"))
        sector_size = be16(d, 7)
        # current profile: user profile N -> its directory sector; otherwise read the factory (ROM) profile
        if entries and 1 <= cur <= len(entries):
            sector = entries[cur - 1][0]
        elif cur >= 0x0100:
            sector = cur
        else:
            sector = 0x0101
        # memoryRead returns 16 bytes and rejects reads past the sector end (255 bytes here),
        # so the last chunk is read at sector_size - 16 and only its new tail is kept.
        data = bytearray(sector_size)
        for addr in list(range(0, sector_size - 16, 16)) + [sector_size - 16]:
            chunk = request(0x8100, 5, bytes([sector >> 8, sector & 0xFF, addr >> 8, addr & 0xFF]))
            data[addr:addr + 16] = chunk[:16]
        data = bytes(data)
        out.append(f"--- profile in sector {sector:#06x} ({'factory ROM' if sector >= 0x0100 else 'user'}) ---")
        out.append(f"report rate byte: {data[0]} ms; default DPI slot {data[1]}; shift DPI slot {data[2]}")
        dpis = [le16(data, 3 + 2 * i) for i in range(5)]
        out.append("DPI slots: " + ", ".join(str(v) for v in dpis if v not in (0, 0xFFFF)))
        out.append(f"profile colour: #{data[13]:02x}{data[14]:02x}{data[15]:02x}")
        labels = ["left", "right", "middle", "BACK side button", "FORWARD side button", "DPI button (behind wheel)"]
        for i in range(min(d[5], 16)):
            b = data[32 + 4 * i: 36 + 4 * i]
            label = labels[i] if i < len(labels) else f"button {i + 1}"
            out.append(f"  button[{i}] {label:26s} -> {describe_binding(b)}   raw={b.hex()}")
        for i in range(min(d[5], 16)):
            b = data[96 + 4 * i: 100 + 4 * i]
            label = labels[i] if i < len(labels) else f"button {i + 1}"
            out.append(f"  G-Shift[{i}] {label:25s} -> {describe_binding(b)}   raw={b.hex()}")
        name_raw = data[160:208]
        try:
            pname = name_raw.decode("utf-16-le").split("\x00")[0]
        except Exception:
            pname = ""
        out.append(f"profile name: {pname!r}")
except Exception as exc:
    out.append(f"STOPPED: {type(exc).__name__}: {exc}")
finally:
    os.close(fd)
print("\n".join(out))
