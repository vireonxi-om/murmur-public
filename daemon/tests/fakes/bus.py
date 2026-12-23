"""A private, throw-away dbus-daemon for tests (never the user's session bus).

No <servicedir>: nothing can be D-Bus-activated on it. The address is exported as
DBUS_SESSION_BUS_ADDRESS only inside the tests that use it.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile

BUS_CONF = """<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:dir={dir}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
"""


class PrivateBus:
    def __init__(self) -> None:
        self.dir = tempfile.mkdtemp(prefix="murmur-test-bus-")
        self.proc: subprocess.Popen | None = None
        self.address = ""

    def start(self) -> str:
        if not shutil.which("dbus-daemon"):
            raise RuntimeError("dbus-daemon not installed")
        conf = os.path.join(self.dir, "bus.conf")
        with open(conf, "w") as fh:
            fh.write(BUS_CONF.format(dir=self.dir))
        self.proc = subprocess.Popen(
            ["dbus-daemon", f"--config-file={conf}", "--nofork", "--nopidfile", "--print-address=1"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        self.address = self.proc.stdout.readline().strip()
        if not self.address:
            self.stop()
            raise RuntimeError("dbus-daemon did not start")
        return self.address

    def stop(self) -> None:
        if self.proc is not None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
            self.proc = None
        shutil.rmtree(self.dir, ignore_errors=True)
