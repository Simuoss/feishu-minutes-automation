from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.repository.orm.dismissed_meeting import DismissedMeetingORM
from app.service.time_utils import utc_now_ms


class DismissedMeetingRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def dismiss(self, owner_user_id: int, minute_token: str) -> None:
        token = (minute_token or "").strip()
        if not token:
            return
        existing = await self._session.execute(
            select(DismissedMeetingORM.id).where(
                DismissedMeetingORM.owner_user_id == owner_user_id,
                DismissedMeetingORM.minute_token == token,
            )
        )
        if existing.scalar_one_or_none() is not None:
            return
        self._session.add(
            DismissedMeetingORM(
                owner_user_id=owner_user_id,
                minute_token=token,
                created_at=utc_now_ms(),
            )
        )
        await self._session.flush()

    async def contains(self, owner_user_id: int, minute_token: str) -> bool:
        token = (minute_token or "").strip()
        if not token:
            return False
        existing = await self._session.execute(
            select(DismissedMeetingORM.id).where(
                DismissedMeetingORM.owner_user_id == owner_user_id,
                DismissedMeetingORM.minute_token == token,
            )
        )
        return existing.scalar_one_or_none() is not None

    async def tokens_for_owner(self, owner_user_id: int) -> set[str]:
        result = await self._session.execute(
            select(DismissedMeetingORM.minute_token).where(
                DismissedMeetingORM.owner_user_id == owner_user_id
            )
        )
        return {row for row in result.scalars().all() if row}

    async def pairs(self) -> set[tuple[int, str]]:
        result = await self._session.execute(
            select(
                DismissedMeetingORM.owner_user_id,
                DismissedMeetingORM.minute_token,
            )
        )
        return {(owner, token) for owner, token in result.all() if token}
