"""FakeTokens: the TokenProvider surface without the Azure CLI."""
from __future__ import annotations

from murmur.auth import AuthError


class FakeTokens:
    def __init__(self, status: str = "ok", message: str = "", fail_prime: bool = False) -> None:
        self.status = status
        self.message = message
        self.fail_prime = fail_prime
        self.primed = 0
        self.refreshing = False
        self.closed = False
        self._listeners = []

    def add_listener(self, cb) -> None:
        self._listeners.append(cb)

    def set(self, status: str, message: str = "") -> None:
        self.status, self.message = status, message
        for cb in self._listeners:
            cb()

    async def prime(self) -> None:
        self.primed += 1
        if self.fail_prime:
            raise AuthError("Run az login")

    def start_background_refresh(self) -> None:
        self.refreshing = True

    async def get(self, scope: str = "") -> str:
        if self.status != "ok":
            raise AuthError(self.message or "no token")
        return "fake-token"

    def headers(self) -> dict[str, str]:
        if self.status != "ok":
            raise AuthError(self.message or "no token")
        return {"Authorization": "Bearer fake-token"}

    async def close(self) -> None:
        self.closed = True
