"""本地会议改名：只动标题，空名不行。"""

from __future__ import annotations

import asyncio

import pytest

from app.data_model.entity.meeting_record import MeetingRecordCreateEntity
from app.repository.uow import UnitOfWork
from app.service.meeting_list_service import MeetingListService

OWNER = 7
TOKEN = "rename-token-1"


def _seed(*, title: str = "原来的名字") -> None:
    async def run() -> None:
        async with UnitOfWork() as uow:
            assert uow.meeting_records is not None
            await uow.meeting_records.create(
                MeetingRecordCreateEntity(
                    feishu_event_id=f"evt:{TOKEN}",
                    event_type="MANUAL",
                    minute_token=TOKEN,
                    title=title,
                    status="COMPLETED",
                    owner_user_id=OWNER,
                )
            )
            await uow.commit()

    asyncio.run(run())


def _load_title() -> str | None:
    async def run() -> str | None:
        async with UnitOfWork() as uow:
            assert uow.meeting_records is not None
            record = await uow.meeting_records.get_latest_by_minute_token(
                TOKEN, owner_user_id=OWNER
            )
            return record.title if record else None

    return asyncio.run(run())


@pytest.mark.usefixtures("_memory_db")
def test_rename_meeting_updates_title():
    _seed()
    title = asyncio.run(
        MeetingListService().rename_meeting(
            TOKEN, owner_user_id=OWNER, title="  新课名  "
        )
    )
    assert title == "新课名"
    assert _load_title() == "新课名"


@pytest.mark.usefixtures("_memory_db")
def test_rename_meeting_rejects_blank():
    _seed()
    with pytest.raises(ValueError, match="不能为空"):
        asyncio.run(
            MeetingListService().rename_meeting(
                TOKEN, owner_user_id=OWNER, title="   "
            )
        )
    assert _load_title() == "原来的名字"


@pytest.mark.usefixtures("_memory_db")
def test_rename_meeting_missing_row():
    with pytest.raises(LookupError):
        asyncio.run(
            MeetingListService().rename_meeting(
                "no-such-token", owner_user_id=OWNER, title="新课名"
            )
        )
