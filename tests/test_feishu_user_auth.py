"""飞书换票落库：写库失败要就地重试，几次仍失败才要求重新授权。"""

import pytest

from app.integrations.feishu.user_auth import (
    FeishuUserAuthClient,
    UserAuthRequiredError,
)


class FlakyStore:
    def __init__(self, fail_times: int) -> None:
        self.fail_times = fail_times
        self.calls = 0
        self.saved = None

    def load(self, user_id: int):
        return {"refresh_token": "old-refresh"}

    def save(self, user_id: int, record: dict) -> None:
        self.calls += 1
        if self.calls <= self.fail_times:
            raise RuntimeError("db busy")
        self.saved = record


def _payload() -> dict:
    return {
        "access_token": "new-access",
        "refresh_token": "new-refresh",
        "expires_in": 7200,
        "refresh_token_expires_in": 604800,
    }


def test_persist_retries_then_saves():
    store = FlakyStore(fail_times=2)
    client = FeishuUserAuthClient(11, store=store)

    client._persist_token_response(_payload())

    assert store.calls == 3
    assert store.saved is not None
    assert store.saved["access_token"] == "new-access"
    assert store.saved["refresh_token"] == "new-refresh"


def test_persist_raises_auth_required_after_three_failures():
    store = FlakyStore(fail_times=3)
    client = FeishuUserAuthClient(11, store=store)

    with pytest.raises(UserAuthRequiredError, match="未能保存"):
        client._persist_token_response(_payload())

    assert store.calls == 3
    assert store.saved is None
