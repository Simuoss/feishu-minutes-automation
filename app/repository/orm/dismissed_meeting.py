from sqlalchemy import BigInteger, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.db_base import Base


class DismissedMeetingORM(Base):
    """用户从列表删掉的会议。刷新云端时靠它挡住，不代表 R2 对象已删。"""

    __tablename__ = "dismissed_meetings"
    __table_args__ = (
        UniqueConstraint(
            "owner_user_id",
            "minute_token",
            name="uq_dismissed_owner_token",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    owner_user_id: Mapped[int] = mapped_column(Integer, index=True)
    minute_token: Mapped[str] = mapped_column(String(128))
    created_at: Mapped[int] = mapped_column(BigInteger)
