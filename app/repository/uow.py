from types import TracebackType
from typing import Self

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import async_session_factory
from app.repository.access_key_repository import AccessKeyRepository
from app.repository.dismissed_meeting_repository import DismissedMeetingRepository
from app.repository.agent_message_repository import AgentMessageRepository
from app.repository.agent_session_repository import AgentSessionRepository
from app.repository.agent_usage_repository import AgentUsageRepository
from app.repository.feishu_user_token_repository import FeishuUserTokenRepository
from app.repository.figure_repository import FigureRepository
from app.repository.invite_code_repository import InviteCodeRepository
from app.repository.meeting_record_repository import MeetingRecordRepository
from app.repository.pipeline_job_repository import PipelineJobRepository
from app.repository.r2_sync_state_repository import R2SyncStateRepository
from app.repository.recording_session_repository import RecordingSessionRepository
from app.repository.redaction_figure_repository import RedactionFigureRepository
from app.repository.share_access_log_repository import ShareAccessLogRepository
from app.repository.share_repository import ShareRepository
from app.repository.summary_run_repository import SummaryRunRepository
from app.repository.system_config_repository import SystemConfigRepository
from app.repository.user_repository import UserRepository
from app.repository.voiceprint_repository import VoiceprintRepository


class UnitOfWork:
    def __init__(self) -> None:
        self._session: AsyncSession | None = None
        self.meeting_records: MeetingRecordRepository | None = None
        self.recording_sessions: RecordingSessionRepository | None = None
        self.access_keys: AccessKeyRepository | None = None
        self.shares: ShareRepository | None = None
        self.share_access_logs: ShareAccessLogRepository | None = None
        self.users: UserRepository | None = None
        self.invite_codes: InviteCodeRepository | None = None
        self.summary_runs: SummaryRunRepository | None = None
        self.figures: FigureRepository | None = None
        self.redaction_figures: RedactionFigureRepository | None = None
        self.feishu_user_tokens: FeishuUserTokenRepository | None = None
        self.pipeline_jobs: PipelineJobRepository | None = None
        self.r2_sync_states: R2SyncStateRepository | None = None
        self.system_configs: SystemConfigRepository | None = None
        self.voiceprints: VoiceprintRepository | None = None
        self.agent_sessions: AgentSessionRepository | None = None
        self.agent_messages: AgentMessageRepository | None = None
        self.agent_usage: AgentUsageRepository | None = None
        self.dismissed_meetings: DismissedMeetingRepository | None = None

    async def __aenter__(self) -> Self:
        self._session = async_session_factory()
        self.meeting_records = MeetingRecordRepository(self._session)
        self.recording_sessions = RecordingSessionRepository(self._session)
        self.access_keys = AccessKeyRepository(self._session)
        self.shares = ShareRepository(self._session)
        self.share_access_logs = ShareAccessLogRepository(self._session)
        self.users = UserRepository(self._session)
        self.invite_codes = InviteCodeRepository(self._session)
        self.summary_runs = SummaryRunRepository(self._session)
        self.figures = FigureRepository(self._session)
        self.redaction_figures = RedactionFigureRepository(self._session)
        self.feishu_user_tokens = FeishuUserTokenRepository(self._session)
        self.pipeline_jobs = PipelineJobRepository(self._session)
        self.r2_sync_states = R2SyncStateRepository(self._session)
        self.system_configs = SystemConfigRepository(self._session)
        self.voiceprints = VoiceprintRepository(self._session)
        self.agent_sessions = AgentSessionRepository(self._session)
        self.agent_messages = AgentMessageRepository(self._session)
        self.agent_usage = AgentUsageRepository(self._session)
        self.dismissed_meetings = DismissedMeetingRepository(self._session)
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        if self._session is None:
            return
        if exc_type is not None:
            await self._session.rollback()
        await self._session.close()

    async def commit(self) -> None:
        if self._session is None:
            raise RuntimeError("UnitOfWork 未初始化")
        await self._session.commit()

    async def rollback(self) -> None:
        if self._session is None:
            raise RuntimeError("UnitOfWork 未初始化")
        await self._session.rollback()
