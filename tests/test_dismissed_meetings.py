"""从列表删除后，入库列表不再带出；标记可以重复写。"""

from __future__ import annotations

import asyncio

import pytest

from app.data_model.entity.meeting_record import MeetingRecordCreateEntity
from app.data_model.entity.user import UserCreateEntity, UserUpdateEntity
from app.repository.uow import UnitOfWork
from app.service.meeting_list_service import MeetingListService

OWNER = 3
TOKEN = "dismiss-token-1"


def _seed() -> None:
    async def run() -> None:
        async with UnitOfWork() as uow:
            assert uow.meeting_records is not None
            await uow.meeting_records.create(
                MeetingRecordCreateEntity(
                    feishu_event_id=f"evt:{TOKEN}",
                    event_type="MANUAL",
                    minute_token=TOKEN,
                    title="要删的课",
                    status="COMPLETED",
                    owner_user_id=OWNER,
                )
            )
            await uow.commit()

    asyncio.run(run())


@pytest.mark.usefixtures("_memory_db")
def test_dismissed_meeting_drops_out_of_stored_list():
    _seed()
    service = MeetingListService()
    before = asyncio.run(service.list_stored_meetings(owner_user_id=OWNER))
    assert any(item["minute_token"] == TOKEN for item in before["items"])

    asyncio.run(service.dismiss_meeting(TOKEN, owner_user_id=OWNER))
    asyncio.run(service.dismiss_meeting(TOKEN, owner_user_id=OWNER))

    after = asyncio.run(service.list_stored_meetings(owner_user_id=OWNER))
    assert all(item["minute_token"] != TOKEN for item in after["items"])


@pytest.mark.usefixtures("_memory_db")
def test_auto_sync_defaults_on_and_can_be_turned_off():
    async def run() -> None:
        async with UnitOfWork() as uow:
            assert uow.users is not None
            created = await uow.users.create(
                UserCreateEntity(username="sync-user", created_at=1, updated_at=1)
            )
            assert created.auto_sync_enabled is True
            assert created.id is not None
            updated = await uow.users.update(
                UserUpdateEntity(id=created.id, auto_sync_enabled=False)
            )
            await uow.commit()
            assert updated is not None
            assert updated.auto_sync_enabled is False

    asyncio.run(run())
