import logging
import shutil
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal

from app.core import runtime_config
from app.core.config import settings
from app.integrations.llm.messages_client import (
    AnthropicMessagesClient,
    LlmClient,
    LlmImage,
    LlmRequestError,
)
from app.integrations.video.ffmpeg_client import (
    FfmpegClient,
    FfmpegError,
    ffmpeg_client,
)
from app.service.figure_audit import (
    audit_items_to_payload,
    figures_to_manifest,
    manifest_to_figures,
)
from app.service.figure_redaction import FigureRedactionService, RedactionOutcome
from app.service.meeting_storage_service import (
    AUDIO_EXTENSIONS,
    MeetingStorageService,
)
from app.service.r2_media_service import r2_media_service
from app.service.scene_detection import (
    SceneDecision,
    SceneDetectionError,
    SceneDetector,
)
from app.service.summary_event_broker import SummaryStatus, summary_broker
from app.service.summary_generation_pool import (
    SummaryGenerationPool,
    summary_generation_pool,
)
from app.service.summary_illustration import (
    PreparedFigure,
    SummaryIllustrationService,
    figure_limit_for_duration,
)
from app.service.summary_scene import (
    Scene,
    load_summary_prompt,
    normalize_scene,
    scene_label,
)
from app.service.transcript_anchor import (
    align_summary_anchors,
    parse_transcript_segments,
)

logger = logging.getLogger(__name__)

SummaryRunMode = Literal["FULL", "REDACT", "WRITE", "R2_SYNC"]
VALID_MODES = {"FULL", "REDACT", "WRITE", "R2_SYNC"}


@dataclass
class SummaryResult:
    minute_token: str
    status: str
    char_count: int = 0
    anchor_total: int = 0
    anchor_aligned: int = 0
    anchor_suspicious: int = 0
    figure_planned: int = 0
    figure_used: int = 0
    truncated: bool = False
    elapsed_seconds: float = 0.0
    error_message: str | None = None
    mode: str = "FULL"


class SummaryGenerationService:
    """基于转写生成 Markdown 纪要，按场景选用讲课、会议或面试模板。"""

    def __init__(
        self,
        storage: MeetingStorageService | None = None,
        llm: LlmClient | None = None,
        pool: SummaryGenerationPool | None = None,
        ffmpeg: FfmpegClient | None = None,
    ) -> None:
        self._storage = storage or MeetingStorageService()
        self._pool = pool or summary_generation_pool
        # 四个环节各走自己那组模型出处（见 Settings 的 *_llm）：成文吃长上下文，
        # 挑图和脱敏是看图出 JSON，判定是一次短分类，负载差得远，供应商也可能不同。
        # 调用方注入了客户端时（测试、替换实现）四处都沿用注入的那个。
        self._llm = llm or AnthropicMessagesClient.for_stage(settings.summary_llm)
        self._illustration = SummaryIllustrationService(
            llm or AnthropicMessagesClient.for_stage(settings.figure_llm),
            ffmpeg or ffmpeg_client,
        )
        self._redaction = FigureRedactionService(
            llm or AnthropicMessagesClient.for_stage(settings.redact_llm)
        )
        self._scene_detector = SceneDetector(
            llm or AnthropicMessagesClient.for_stage(settings.scene_llm)
        )

    async def generate(
        self,
        minute_token: str,
        *,
        owner_user_id: int,
        force: bool = False,
        mode: str = "FULL",
        pipeline_job_id: int | None = None,
    ) -> SummaryResult:
        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        run_mode = (mode or "FULL").strip().upper()
        if run_mode not in VALID_MODES:
            message = f"不支持的生成模式: {mode}"
            broker.fail(message)
            return SummaryResult(
                minute_token=minute_token,
                status=SummaryStatus.FAILED.value,
                error_message=message,
                mode=run_mode,
            )

        from app.service.progress_profile import resolve_progress_profile

        profile = await resolve_progress_profile(
            minute_token,
            owner_user_id=owner_user_id,
            storage=self._storage,
        )
        broker.set_profile(profile.to_dict())

        if run_mode == "R2_SYNC":
            return await self._run_r2_sync(
                minute_token, owner_user_id=owner_user_id
            )

        if self._pool.is_active(minute_token, owner_user_id=owner_user_id):
            logger.info("纪要生成任务已在进行中，等待同一轮结束 token=%s", minute_token)
            self._pool.sync_broker_status(
                minute_token, owner_user_id=owner_user_id
            )
            return await self._pool.submit(
                minute_token,
                lambda: self._generate_in_pool(
                    minute_token,
                    "",
                    run_mode,
                    owner_user_id=owner_user_id,
                    pipeline_job_id=pipeline_job_id,
                ),
                owner_user_id=owner_user_id,
            )

        # FULL/WRITE 在无 force 且已有纪要时跳过；REDACT 允许在已有纪要上重跑脱敏
        # 注意：此处必须用 async 读接口。同步 read_* 会经 run_async 堵死事件循环，
        # 与同进程 ffmpeg 子进程管道互相等待，表现为「已排队却永不开始生成」。
        if run_mode in {"FULL", "WRITE"} and not force:
            existing = await self._storage.read_summary_async(
                minute_token, owner_user_id=owner_user_id
            )
            if existing is not None:
                logger.info("纪要已存在，跳过重复生成 token=%s mode=%s", minute_token, run_mode)
                broker.complete(existing["content"], existing.get("meta") or {})
                from app.service.metadata_db_service import set_summary_status

                await set_summary_status(
                    minute_token, "COMPLETED", owner_user_id=owner_user_id
                )
                return SummaryResult(
                    minute_token=minute_token,
                    status=SummaryStatus.COMPLETED.value,
                    char_count=len(existing["content"]),
                    mode=run_mode,
                )

        # 故意读未换名的版本：纪要正文里留着「说话人N」，展示时再按声纹库贴真名。
        # 若这里喂真名进去，名字就被写死在正文里，以后改名只能重跑纪要才跟得上。
        transcript = await self._storage.read_transcript_async(
            minute_token, owner_user_id=owner_user_id, apply_names=False
        )
        if not transcript or not transcript.strip():
            message = "本地没有转写文本，请先下载该会议的转写记录"
            logger.error(
                "生成纪要失败 token=%s：本地转写缺失，怀疑该会议尚未下载或下载时转写导出失败",
                minute_token,
            )
            broker.fail(message)
            return SummaryResult(
                minute_token=minute_token,
                status=SummaryStatus.FAILED.value,
                error_message=message,
                mode=run_mode,
            )

        from app.service.owner_summary_gate import owner_summary_gate

        async with owner_summary_gate.hold(
            owner_user_id,
            on_wait=lambda stage: broker.update(percent=8, stage=stage),
        ):
            return await self._pool.submit(
                minute_token,
                lambda: self._generate_in_pool(
                    minute_token,
                    transcript,
                    run_mode,
                    owner_user_id=owner_user_id,
                    pipeline_job_id=pipeline_job_id,
                ),
                owner_user_id=owner_user_id,
            )

    async def _run_r2_sync(
        self, minute_token: str, *, owner_user_id: int
    ) -> SummaryResult:
        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        broker.update(percent=10, stage="同步配图到 R2")
        try:
            uploaded = await r2_media_service.sync_assets(
                minute_token, owner_user_id=owner_user_id
            )
        except Exception as exc:  # noqa: BLE001
            message = f"同步 R2 失败: {exc}"
            logger.error("配图同步 R2 失败 token=%s：%s", minute_token, exc)
            broker.fail(message)
            return SummaryResult(
                minute_token=minute_token,
                status=SummaryStatus.FAILED.value,
                error_message=message,
                mode="R2_SYNC",
            )
        existing = await self._storage.read_summary_async(
            minute_token, owner_user_id=owner_user_id
        )
        content = (existing or {}).get("content") or ""
        meta = dict((existing or {}).get("meta") or {})
        meta["r2_synced_at"] = datetime.now(timezone.utc).isoformat()
        meta["r2_uploaded"] = uploaded
        if existing is not None:
            await self._storage.save_summary_async(
                minute_token, content, meta, owner_user_id=owner_user_id
            )
        broker.complete(content, meta)
        logger.info("R2 同步完成 token=%s uploaded=%d", minute_token, uploaded)
        return SummaryResult(
            minute_token=minute_token,
            status=SummaryStatus.COMPLETED.value,
            char_count=len(content),
            mode="R2_SYNC",
        )

    async def _load_prepared_figures(
        self, minute_token: str, *, owner_user_id: int
    ) -> list[PreparedFigure]:
        """从 DB 清单 + assets 重建配图；无清单时回退扫描 assets 目录。"""
        assets = self._storage.get_assets_dir(
            minute_token, owner_user_id=owner_user_id
        )
        from app.service.metadata_db_service import read_figures_manifest

        try:
            manifest = await read_figures_manifest(
                minute_token, owner_user_id=owner_user_id
            )
        except Exception as exc:  # noqa: BLE001
            logger.error(
                "从 DB 读取配图清单失败 token=%s，将回退扫描 assets。err=%s",
                minute_token,
                exc,
            )
            manifest = None
        if manifest is not None:
            figures = manifest_to_figures(manifest, assets)
            if figures:
                return figures
        if not assets.is_dir():
            return []
        figures = []
        for path in sorted(assets.glob("fig-*.jpg")):
            figure_id = path.stem
            figures.append(
                PreparedFigure(
                    figure_id=figure_id,
                    relative_path=f"assets/{path.name}",
                    path=path,
                    timestamp="00:00:00",
                    frame_seconds=0.0,
                    expect="",
                    purpose="",
                )
            )
        return figures

    async def _persist_manifest(
        self, minute_token: str, figures: list[PreparedFigure], *, owner_user_id: int
    ) -> None:
        payload = figures_to_manifest(figures)
        from app.service.metadata_db_service import replace_figures_from_manifest

        await replace_figures_from_manifest(
            minute_token, payload, owner_user_id=owner_user_id
        )

    async def _persist_redaction_audit(
        self,
        minute_token: str,
        outcome: RedactionOutcome,
        *,
        owner_user_id: int,
    ) -> None:
        payload = audit_items_to_payload(
            outcome.items,
            scanned=outcome.scanned,
            sensitive=outcome.sensitive,
            redacted=outcome.redacted,
            abandoned=outcome.abandoned,
        )
        from app.service.metadata_db_service import replace_redaction_from_audit

        await replace_redaction_from_audit(
            minute_token, payload, owner_user_id=owner_user_id
        )
    async def _run_redaction(
        self,
        minute_token: str,
        figures: list[PreparedFigure],
        *,
        owner_user_id: int,
    ) -> tuple[list[PreparedFigure], dict[str, int]]:
        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        empty_meta = {
            "figure_scanned": 0,
            "figure_sensitive": 0,
            "figure_redacted": 0,
            "figure_abandoned": 0,
        }
        if not figures or not runtime_config.get_bool("SUMMARY_REDACT", True):
            return figures, empty_meta

        broker.update(
            percent=32,
            stage=f"扫描 {len(figures)} 张截图是否含敏感信息",
        )
        redact_work = (
            self._storage.get_frames_work_dir(
                minute_token, owner_user_id=owner_user_id
            )
            / "redact"
        )
        originals = self._storage.get_redaction_originals_dir(
            minute_token, owner_user_id=owner_user_id
        )
        try:
            outcome = await self._redaction.redact_figures(
                figures,
                redact_work,
                originals,
                on_stage=lambda stage: broker.update(percent=35, stage=stage),
                on_attempt=lambda attempt, total: broker.mark_attempt(
                    attempt,
                    total,
                    label="敏感信息扫描/打码复核",
                ),
            )
        except Exception:
            logger.exception(
                "脱敏流程异常 token=%s，隐私优先丢弃全部候选截图",
                minute_token,
            )
            for fig in figures:
                fig.path.unlink(missing_ok=True)
            await self._persist_redaction_audit(
                minute_token,
                RedactionOutcome(
                    figures=[],
                    scanned=len(figures),
                    abandoned=len(figures),
                    items=[],
                ),
                owner_user_id=owner_user_id,
            )
            shutil.rmtree(
                self._storage.get_frames_work_dir(
                    minute_token, owner_user_id=owner_user_id
                ),
                ignore_errors=True,
            )
            return [], {
                "figure_scanned": len(figures),
                "figure_sensitive": 0,
                "figure_redacted": 0,
                "figure_abandoned": len(figures),
            }

        await self._persist_redaction_audit(
            minute_token, outcome, owner_user_id=owner_user_id
        )
        shutil.rmtree(
            self._storage.get_frames_work_dir(
                minute_token, owner_user_id=owner_user_id
            ),
            ignore_errors=True,
        )
        return outcome.figures, {
            "figure_scanned": outcome.scanned,
            "figure_sensitive": outcome.sensitive,
            "figure_redacted": outcome.redacted,
            "figure_abandoned": outcome.abandoned,
        }

    def _is_audio_only(self, minute_token: str, *, owner_user_id: int) -> bool:
        """本地媒体只有音频。用来在碰 R2 之前就判掉配图。"""
        media = self._storage.find_media_path(
            minute_token, owner_user_id=owner_user_id
        )
        return media is not None and media.suffix.lower() in AUDIO_EXTENSIONS

    async def _prepare_figures(
        self,
        minute_token: str,
        transcript: str,
        *,
        scene: Scene,
        owner_user_id: int,
    ) -> list[PreparedFigure]:
        """有视频时先让模型挑出想看的时刻，再抽成截图；任何环节失败都退回纯文字纪要。"""
        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        if not runtime_config.get_bool("SUMMARY_ILLUSTRATE", True):
            return []

        video_path = self._storage.find_video_path(
            minute_token, owner_user_id=owner_user_id
        )
        if video_path is None and self._is_audio_only(
            minute_token, owner_user_id=owner_user_id
        ):
            # 纯音频会议不必去 R2 兜一圈，那上面也不会有分享片
            logger.info(
                "会议 %s 只有音频，按纯文字纪要生成", minute_token
            )
            return []
        if video_path is None:
            video_path = await r2_media_service.ensure_local_video(
                minute_token, owner_user_id=owner_user_id
            )
        if video_path is None:
            logger.info(
                "会议 %s 无本地视频且无法从 R2 拉取，按纯文字纪要生成",
                minute_token,
            )
            return []

        broker.update(percent=6, stage="探测视频信息")
        try:
            video = await self._illustration.probe_video(video_path)
        except FfmpegError as exc:
            logger.warning(
                "视频探测失败，本次降级为纯文字纪要 token=%s：%s",
                minute_token,
                exc,
            )
            return []

        if not video.has_video_stream:
            logger.info(
                "媒体文件 %s 没有视频流（可能是纯音频容器），按纯文字纪要生成",
                video_path.name,
            )
            return []

        work_dir = self._storage.get_frames_work_dir(
            minute_token, owner_user_id=owner_user_id
        )
        broker.update(
            percent=8,
            stage=f"抽取画面样本供模型判断（视频约 {video.duration_seconds / 60:.0f} 分钟）",
        )
        sample_frames = await self._illustration.extract_plan_samples(video, work_dir)
        if not sample_frames:
            logger.info("会议 %s 未能抽出规划样本帧，跳过截图规划", minute_token)
            return []

        figure_limit = figure_limit_for_duration(video.duration_seconds)
        logger.info(
            "会议 %s 视频约 %.0f 分钟，本场配图上限 %d 张",
            minute_token,
            video.duration_seconds / 60,
            figure_limit,
        )
        broker.update(
            percent=12,
            stage=f"根据抽帧判断是否共享屏幕并规划截图（上限 {figure_limit} 张）",
        )
        broker.clear_plan_items()
        logger.info(
            "开始调用模型规划配图 token=%s samples=%s transcript_chars=%s limit=%s",
            minute_token,
            len(sample_frames),
            len(transcript),
            figure_limit,
        )
        plan = await self._illustration.plan_screenshots(
            transcript,
            sample_frames=sample_frames,
            limit=figure_limit,
            scene=scene,
            on_attempt=lambda attempt, total: broker.mark_attempt(
                attempt,
                total,
                label="模型正在看抽帧样本并挑选需要配图的时刻",
            ),
            on_candidate=lambda timestamp, expect: broker.add_plan_item(
                timestamp, expect
            ),
        )
        if not plan.screen_shared:
            logger.info(
                "模型依据抽帧判定会议 %s 没有共享屏幕，按纯文字纪要生成。理由：%s",
                minute_token,
                plan.reason or "（未说明）",
            )
            return []
        if not plan.items:
            logger.info("模型未挑出需要配图的时刻 token=%s，按纯文字纪要生成", minute_token)
            return []

        broker.update(
            percent=25,
            stage=f"抽取 {len(plan.items)} 处画面并筛选",
        )
        self._storage.clear_assets(minute_token, owner_user_id=owner_user_id)
        figures = await self._illustration.prepare_figures(
            minute_token,
            video,
            plan.items,
            self._storage.ensure_assets_dir(
                minute_token, owner_user_id=owner_user_id
            ),
            work_dir,
            limit=figure_limit,
        )
        if figures:
            await self._persist_manifest(
                minute_token, figures, owner_user_id=owner_user_id
            )
        return figures

    async def _write_summary(
        self,
        minute_token: str,
        transcript: str,
        figures: list[PreparedFigure],
        *,
        figure_prepared: int,
        redaction_meta: dict[str, int],
        mode: str,
        decision: SceneDecision,
        owner_user_id: int,
    ) -> SummaryResult:
        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        segments = parse_transcript_segments(transcript)
        system_prompt = load_summary_prompt(decision.scene)
        user_content = f"<transcript>\n{transcript}\n</transcript>"
        images: list[LlmImage] = []
        writing_label = f"模型生成中（{decision.label}纪要）"
        if figures:
            writing_label = f"模型正在读 {len(figures)} 张截图，首个字出现前约需 1~2 分钟"
            system_prompt = (
                f"{system_prompt}\n\n{self._illustration.load_addendum(decision.scene)}"
            )
            user_content = (
                f"{self._illustration.build_manifest(figures)}\n\n{user_content}"
            )
            images = self._illustration.to_images(figures)
            broker.update(percent=40, stage=writing_label)

        try:
            completion = await self._llm.complete(
                system_prompt,
                user_content,
                images=images or None,
                on_attempt=lambda attempt, total: broker.mark_attempt(
                    attempt, total, label=writing_label
                ),
                on_delta=lambda chunk: broker.append_delta(chunk),
                on_restart=lambda: broker.reset_buffer(),
            )
        except LlmRequestError as exc:
            logger.error(
                "生成纪要失败 token=%s：模型服务不可用，本次已重试 %d 次。%s",
                minute_token,
                exc.attempts,
                exc,
            )
            broker.fail(str(exc))
            return SummaryResult(
                minute_token=minute_token,
                status=SummaryStatus.FAILED.value,
                error_message=str(exc),
                mode=mode,
            )
        except OSError as exc:
            logger.exception("生成纪要失败 token=%s：读取提示词文件出错", minute_token)
            broker.fail(f"提示词加载失败: {exc}")
            return SummaryResult(
                minute_token=minute_token,
                status=SummaryStatus.FAILED.value,
                error_message=f"提示词加载失败: {exc}",
                mode=mode,
            )

        if completion.truncated:
            logger.warning(
                "纪要因模型输出上限被截断 token=%s，结尾段落可能不完整；"
                "当前 LLM_MAX_TOKENS=%s（0 表示按平台上限），怀疑转写过长或模型提前停写",
                minute_token,
                runtime_config.get_int("LLM_MAX_TOKENS", 0),
            )

        broker.update(percent=90, stage="校正时间锚点")
        alignment = align_summary_anchors(completion.text.strip(), segments)

        used_figures = figures
        if figures:
            broker.update(percent=93, stage="清理未采用的截图")
            used_figures = self._illustration.drop_unreferenced(alignment.text, figures)
            # 成文后清单只保留实际用上的图，便于 WRITE 重跑
            await self._persist_manifest(
                minute_token, used_figures, owner_user_id=owner_user_id
            )

        broker.update(percent=95, stage="写入本地文件")
        meta = {
            "minute_token": minute_token,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "model": settings.summary_llm.model,
            "input_tokens": completion.input_tokens,
            "output_tokens": completion.output_tokens,
            "attempts": completion.attempts,
            "elapsed_seconds": round(completion.elapsed_seconds, 1),
            "stop_reason": completion.stop_reason,
            "truncated": completion.truncated,
            "transcript_chars": len(transcript),
            "summary_chars": len(alignment.text),
            "anchor_total": alignment.total,
            "anchor_aligned": alignment.aligned,
            "anchor_suspicious": alignment.suspicious,
            "figure_planned": figure_prepared,
            "figure_for_writing": len(figures),
            "figure_used": len(used_figures),
            "run_mode": mode,
            "scene": decision.scene,
            "scene_reason": decision.reason,
            **redaction_meta,
        }
        # 合并已有脱敏统计（WRITE 模式未重跑脱敏时保留上次）
        if mode == "WRITE":
            previous = await self._storage.read_summary_async(
                minute_token, owner_user_id=owner_user_id
            )
            prev_meta = (previous or {}).get("meta") or {}
            for key in (
                "figure_scanned",
                "figure_sensitive",
                "figure_redacted",
                "figure_abandoned",
            ):
                if meta.get(key, 0) == 0 and prev_meta.get(key) is not None:
                    meta[key] = prev_meta.get(key)

        await self._storage.save_summary_async(
            minute_token, alignment.text, meta, owner_user_id=owner_user_id
        )
        await r2_media_service.sync_assets_safe(
            minute_token, owner_user_id=owner_user_id
        )
        broker.complete(alignment.text, meta)

        logger.info(
            "纪要生成完成 token=%s mode=%s scene=%s 用时 %.0fs / %d 次尝试 / 输出 %d 字 / "
            "锚点 %d 个（吸附 %d）/ 配图 %d 张（备选 %d）",
            minute_token,
            mode,
            decision.scene,
            completion.elapsed_seconds,
            completion.attempts,
            len(alignment.text),
            alignment.total,
            alignment.aligned,
            len(used_figures),
            len(figures),
        )
        return SummaryResult(
            minute_token=minute_token,
            status=SummaryStatus.COMPLETED.value,
            char_count=len(alignment.text),
            anchor_total=alignment.total,
            anchor_aligned=alignment.aligned,
            anchor_suspicious=len(alignment.suspicious),
            figure_planned=figure_prepared,
            figure_used=len(used_figures),
            truncated=completion.truncated,
            elapsed_seconds=completion.elapsed_seconds,
            mode=mode,
        )

    async def _rerun_redaction_only(
        self,
        minute_token: str,
        *,
        job_id: int,
        owner_user_id: int,
    ) -> SummaryResult:
        """REDACT：只对已有配图重跑脱敏，正文原样保留，因此不需要判定场景。"""
        from app.service.pipeline_job_service import update_job

        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        figures = await self._load_prepared_figures(
            minute_token, owner_user_id=owner_user_id
        )
        if not figures:
            message = "没有可脱敏的配图，请先完整生成一次带图纪要"
            broker.fail(message)
            await update_job(
                job_id,
                status="FAILED",
                stage="FAILED",
                error_message=message,
                finished=True,
            )
            return SummaryResult(
                minute_token=minute_token,
                status=SummaryStatus.FAILED.value,
                error_message=message,
                mode="REDACT",
            )

        figure_prepared = len(figures)
        # 用原图目录覆盖 assets 再跑，避免对已打码图二次扫描
        originals = self._storage.get_redaction_originals_dir(
            minute_token, owner_user_id=owner_user_id
        )
        restored: list[PreparedFigure] = []
        for fig in figures:
            original = originals / f"{fig.figure_id}.jpg"
            if original.is_file():
                shutil.copy2(original, fig.path)
            if fig.path.is_file():
                restored.append(fig)
        figures, redaction_meta = await self._run_redaction(
            minute_token, restored, owner_user_id=owner_user_id
        )
        await self._persist_manifest(
            minute_token, figures, owner_user_id=owner_user_id
        )
        # 更新 meta 中的脱敏统计，保留正文
        existing = await self._storage.read_summary_async(
            minute_token, owner_user_id=owner_user_id
        )
        content = (existing or {}).get("content") or ""
        meta = dict((existing or {}).get("meta") or {})
        meta.update(redaction_meta)
        meta["redacted_at"] = datetime.now(timezone.utc).isoformat()
        meta["run_mode"] = "REDACT"
        if existing is not None:
            await self._storage.save_summary_async(
                minute_token, content, meta, owner_user_id=owner_user_id
            )
        broker.complete(content, meta)
        logger.info(
            "仅脱敏完成 token=%s 扫描 %d / 打码 %d / 放弃 %d",
            minute_token,
            redaction_meta["figure_scanned"],
            redaction_meta["figure_redacted"],
            redaction_meta["figure_abandoned"],
        )
        await update_job(
            job_id, status="COMPLETED", stage="DONE", percent=100.0, finished=True
        )
        return SummaryResult(
            minute_token=minute_token,
            status=SummaryStatus.COMPLETED.value,
            char_count=len(content),
            figure_planned=figure_prepared,
            figure_used=len(figures),
            mode="REDACT",
        )

    async def _resolve_scene(
        self,
        minute_token: str,
        transcript: str,
        mode: str,
        *,
        owner_user_id: int,
    ) -> SceneDecision:
        """定下这份转写用哪套模板。WRITE 重跑时沿用上次判定，不重复分类。"""
        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        if mode == "WRITE":
            existing = await self._storage.read_summary_async(
                minute_token, owner_user_id=owner_user_id
            )
            prev_meta = (existing or {}).get("meta") or {}
            saved = normalize_scene(prev_meta.get("scene"))
            if saved is not None:
                logger.info(
                    "沿用上次判定的场景 %s，本次不重复分类 token=%s", saved, minute_token
                )
                return SceneDecision(
                    scene=saved,
                    reason=str(prev_meta.get("scene_reason") or "").strip(),
                )

        broker.update(percent=6, stage="判断这场录音的场景（讲课 / 会议 / 面试）")
        decision = await self._scene_detector.detect(
            transcript,
            on_attempt=lambda attempt, total: broker.mark_attempt(
                attempt, total, label="判断这场录音的场景（讲课 / 会议 / 面试）"
            ),
        )
        broker.update(
            percent=6,
            stage=f"场景判定为{decision.label}：{decision.reason or '未说明依据'}",
        )
        return decision

    async def _generate_in_pool(
        self,
        minute_token: str,
        transcript: str,
        mode: str = "FULL",
        *,
        owner_user_id: int,
        pipeline_job_id: int | None = None,
    ) -> SummaryResult:
        broker = summary_broker.bind(minute_token, owner_user_id=owner_user_id)
        from app.service.llm_call_pool import reset_wait_stage_hook, set_wait_stage_hook
        from app.service.pipeline_job_service import start_job, update_job

        job_id = pipeline_job_id
        if job_id is None:
            job_id = await start_job(
                minute_token,
                job_type="SUMMARY",
                mode=mode,
                stage="START",
                owner_user_id=owner_user_id,
            )
        hook_token = set_wait_stage_hook(
            lambda stage: broker.update(percent=max(8, 8), stage=stage)
        )
        try:
            broker.update(percent=5, stage="解析转写文本")
            await update_job(job_id, stage="PARSE_TRANSCRIPT", percent=5.0)
            segments = parse_transcript_segments(transcript)
            logger.info(
                "开始生成纪要 token=%s mode=%s 转写 %d 字 / %d 个发言段落",
                minute_token,
                mode,
                len(transcript),
                len(segments),
            )

            redaction_meta = {
                "figure_scanned": 0,
                "figure_sensitive": 0,
                "figure_redacted": 0,
                "figure_abandoned": 0,
            }
            figure_prepared = 0
            figures: list[PreparedFigure] = []

            if mode == "REDACT":
                return await self._rerun_redaction_only(
                    minute_token,
                    job_id=job_id,
                    owner_user_id=owner_user_id,
                )

            # 判定必须早于抽帧：判错场景整份纪要都会跑偏，而且要失败就趁早失败，
            # 不该让用户等完几分钟抽帧再看到错误
            await update_job(job_id, stage="DETECT_SCENE", percent=6.0)
            try:
                decision = await self._resolve_scene(
                    minute_token, transcript, mode, owner_user_id=owner_user_id
                )
            except (SceneDetectionError, LlmRequestError) as exc:
                message = f"场景判定失败，未生成纪要：{exc}"
                logger.error(
                    "场景判定失败 token=%s，不猜场景直接中止：%s", minute_token, exc
                )
                broker.fail(message)
                await update_job(
                    job_id,
                    status="FAILED",
                    stage="FAILED",
                    error_message=message,
                    finished=True,
                )
                return SummaryResult(
                    minute_token=minute_token,
                    status=SummaryStatus.FAILED.value,
                    error_message=message,
                    mode=mode,
                )
            logger.info(
                "本场按%s纪要生成 token=%s，判定依据：%s",
                scene_label(decision.scene),
                minute_token,
                decision.reason or "（未说明）",
            )

            if mode == "FULL":
                from app.service.progress_profile import resolve_progress_profile

                profile = await resolve_progress_profile(
                    minute_token,
                    owner_user_id=owner_user_id,
                    storage=self._storage,
                )
                broker.set_profile(profile.to_dict())
                if profile.has_figures:
                    try:
                        figures = await self._prepare_figures(
                            minute_token,
                            transcript,
                            scene=decision.scene,
                            owner_user_id=owner_user_id,
                        )
                    except LlmRequestError as exc:
                        logger.warning(
                            "截图计划阶段模型不可用，本次降级为纯文字纪要 token=%s：%s",
                            minute_token,
                            exc,
                        )
                        figures = []
                    except FfmpegError as exc:
                        logger.warning(
                            "抽帧失败，本次降级为纯文字纪要 token=%s：%s",
                            minute_token,
                            exc,
                        )
                        figures = []
                    figure_prepared = len(figures)
                    figures, redaction_meta = await self._run_redaction(
                        minute_token, figures, owner_user_id=owner_user_id
                    )
                else:
                    figures = []
                    broker.update(percent=40, stage="本场无画面，直接成文")
                    await update_job(job_id, stage="WRITE", percent=40.0)
                result = await self._write_summary(
                    minute_token,
                    transcript,
                    figures,
                    figure_prepared=figure_prepared,
                    redaction_meta=redaction_meta,
                    mode=mode,
                    decision=decision,
                    owner_user_id=owner_user_id,
                )
                await update_job(
                    job_id,
                    status=result.status,
                    stage="DONE",
                    percent=100.0,
                    error_message=result.error_message,
                    finished=True,
                )
                if result.status == SummaryStatus.COMPLETED.value:
                    r2_media_service.spawn_finalize_after_summary(
                        minute_token, owner_user_id=owner_user_id
                    )
                return result

            # WRITE：跳过抽帧与脱敏，直接成文
            figures = await self._load_prepared_figures(
                minute_token, owner_user_id=owner_user_id
            )
            figure_prepared = len(figures)
            result = await self._write_summary(
                minute_token,
                transcript,
                figures,
                figure_prepared=figure_prepared,
                redaction_meta=redaction_meta,
                mode=mode,
                decision=decision,
                owner_user_id=owner_user_id,
            )
            await update_job(
                job_id,
                status=result.status,
                stage="DONE",
                percent=100.0,
                error_message=result.error_message,
                finished=True,
            )
            if result.status == SummaryStatus.COMPLETED.value:
                r2_media_service.spawn_finalize_after_summary(
                    minute_token, owner_user_id=owner_user_id
                )
            return result
        except Exception as exc:
            await update_job(
                job_id,
                status="FAILED",
                stage="FAILED",
                error_message=str(exc),
                finished=True,
            )
            raise
        finally:
            reset_wait_stage_hook(hook_token)


summary_generation_service = SummaryGenerationService()
