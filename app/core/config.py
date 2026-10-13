from dataclasses import dataclass

from pydantic_settings import BaseSettings, SettingsConfigDict


@dataclass(frozen=True)
class LlmEndpoint:
    """一个环节的模型出处。

    三件套绑在一起取：换供应商时地址、密钥、模型名必须同时换，分开读容易出现
    「拿 A 家的密钥打 B 家的地址」。overridden 记下哪几样是这个环节自己填的，
    启动时用来打分工表，也用来发现只填了一半的配置。
    """

    stage: str
    base_url: str
    api_key: str
    model: str
    overridden: frozenset[str]

    @property
    def is_default(self) -> bool:
        return not self.overridden


class Settings(BaseSettings):
    model_config: SettingsConfigDict = SettingsConfigDict(  # pyright: ignore[reportIncompatibleVariableOverride]
        # 本机与容器共用根目录 .env；docker/.env 只放编排变量，后读的覆盖先读的
        env_file=(".env", "docker/.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # ---------- 常驻 .env（不进配置表）----------
    feishu_app_id: str
    feishu_app_secret: str

    # 超级管理员解锁口令（兑换 SUPER_ADMIN JWT）；兼容旧名 ADMIN_TOKEN
    admin_token: str = ""
    super_admin_token: str = ""

    # 用户/超管 JWT
    jwt_secret: str = ""
    jwt_expire_seconds: int = 604800
    # 刷新票比访问票长；每次 /auth/refresh 会连刷新票一起换新
    jwt_refresh_expire_seconds: int = 2592000

    @property
    def resolved_super_admin_token(self) -> str:
        return (self.super_admin_token or self.admin_token or "").strip()

    app_host: str = "0.0.0.0"
    app_port: int = 7354
    app_debug: bool = False

    frontend_host: str = "0.0.0.0"
    frontend_port: int = 7355
    frontend_origin: str = "http://127.0.0.1:7355"
    api_public_base: str = "http://127.0.0.1:7355"

    database_url: str = "sqlite+aiosqlite:///./data/app.db"
    storage_root: str = "./data/meetings"

    feishu_api_base: str = "https://open.feishu.cn"
    feishu_oauth_authorize_url: str = "https://accounts.feishu.cn/open-apis/authen/v1/authorize"
    feishu_oauth_token_url: str = "https://accounts.feishu.cn/oauth/v3/token"
    # 单项兼容；多项白名单请用 FEISHU_OAUTH_REDIRECT_URIS（逗号分隔，本地+公网都登记）
    feishu_oauth_redirect_uri: str = "http://127.0.0.1:7355/api/v1/auth/feishu/callback"
    feishu_oauth_redirect_uris: str = ""
    feishu_oauth_scopes: str = (
        "minutes:minutes.search:read minutes:minutes.basic:read "
        "minutes:minutes.media:export minutes:minutes.transcript:export offline_access"
    )
    # 飞书 SSO 建号是否强制邀请码（当前默认关闭，预留开关）
    feishu_sso_require_invite: bool = False

    # 兜底的一组：下面各环节没自己填的项都回落到这里
    # step-explore 走 Step Plan 通道；SDK/自拼路径都会再接 /v1/messages
    llm_base_url: str = "https://api.stepfun.com/step_plan"
    llm_api_key: str = ""
    llm_model: str = "step-explore"

    # ---------- 各环节的模型出处 ----------
    # 每个环节一组 BASE_URL / API_KEY / MODEL，逐项留空则回落到上面那组。
    # 只想换模型就只填 MODEL；整个环节换供应商要三样一起填。
    # 纪要成文：整篇转写进去、成篇 markdown 出来，长上下文长输出，全站最贵的一步
    llm_summary_base_url: str = ""
    llm_summary_api_key: str = ""
    llm_summary_model: str = ""
    # 挑图：一次几十张候选帧进去，回一小段 JSON，必须能看图
    llm_figure_base_url: str = ""
    llm_figure_api_key: str = ""
    llm_figure_model: str = ""
    # 配图脱敏：扫敏感信息再复核马赛克，同样必须能看图
    llm_redact_base_url: str = ""
    llm_redact_api_key: str = ""
    llm_redact_model: str = ""
    # 场景判定：一次短分类，用快模型省掉主模型动辄数分钟的排队
    llm_scene_base_url: str = ""
    llm_scene_api_key: str = ""
    llm_scene_model: str = "step-3.7-flash"
    # 划词答疑：短问快答，可能带用户贴的图
    llm_ask_base_url: str = ""
    llm_ask_api_key: str = ""
    llm_ask_model: str = ""

    # 自建转写走文件异步接口。Step Plan 只有 SSE 转写，没有这条带说话人分离的地址
    step_asr_base_url: str = "https://api.stepfun.com"
    # 留空则复用 llm_api_key（同一个平台的密钥）
    step_asr_api_key: str = ""
    step_asr_model: str = "stepaudio-2.5-asr"
    # 声纹嵌入模型（sherpa-onnx 加载的 onnx 文件），相对路径按项目根解析
    speaker_embedding_model_path: str = (
        "models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
    )

    ffmpeg_path: str = "ffmpeg"
    ffprobe_path: str = "ffprobe"

    # Cloudflare R2：密钥与桶常驻 .env；画质/TTL 见下方种子项
    r2_enabled: bool = False
    r2_account_id: str = ""
    r2_access_key_id: str = ""
    r2_secret_access_key: str = ""
    r2_bucket: str = ""

    # ---------- 配置表种子（首次写入 system_configs；运行时以 runtime_config 为准）----------
    # 0 表示不人为截断，请求时按平台允许的上限发送
    llm_max_tokens: int = 0
    llm_timeout_seconds: float = 600.0
    llm_max_attempts: int = 5
    # 全局大模型 HTTP 调用并发（纪要/脱敏/挑图/答疑等共用）；过高易 429
    llm_concurrency: int = 20

    # 妙记下载队列并发（媒体 + 转写拉取）
    download_concurrency: int = 5

    summary_auto_generate: bool = True

    # minutes.minute.generated_v1 可能早于转写就绪发出（2091003），下载前按这个节奏重试
    minute_ready_max_attempts: int = 8
    minute_ready_retry_seconds: float = 15.0

    # 有视频的会议改走"配图纪要"流水线：规划截图 -> 抽帧筛选 -> 脱敏 -> 成文
    summary_illustrate: bool = True
    # 配图上限按时长：首小时 base 张，之后每多半小时 +per 张（不足半小时按半小时）
    summary_figures_first_hour: int = 20
    summary_figures_per_extra_half_hour: int = 6
    summary_figure_batch_size: int = 6
    # 成文前敏感信息扫描 + 马赛克复核；关闭则直接把候选图交给成文模型
    summary_redact: bool = True
    summary_redact_max_attempts: int = 3
    # 马赛克像素块边长（越大越糊）；区域会再外扩约 2%
    summary_redact_mosaic_block: int = 12

    frame_max_width: int = 1920
    # ffmpeg -q:v，2 最好 31 最差；讲课录屏多是文字，画质不能压太狠
    frame_jpeg_quality: int = 3
    # 讲话往往滞后于画面，围绕候选时间点抽一簇再挑，单位为秒
    frame_burst_offsets: str = "-2,1,4,8"
    frame_regrab_limit: int = 3

    # 飞书免费版只转写前几分钟：末条时间戳不到时长的这个比例，就判定为转写被截断，改走自建转写
    step_asr_enabled: bool = True
    transcript_coverage_threshold: float = 0.9
    asr_poll_interval_seconds: float = 3.0
    asr_max_wait_seconds: float = 1800.0
    asr_max_attempts: int = 3
    # 单次识别的音频长度：实测二十几分钟就会被拒，15 分钟留了余量
    asr_chunk_minutes: float = 15.0
    asr_chunk_concurrency: int = 3
    # 在分段边界前后各找这么久的静音，把刀口挪过去避免劈断句子；0 表示按整数倍硬切
    asr_boundary_search_seconds: float = 15.0

    # 声纹匹配：余弦相似度高于阈值就认为是同一个人
    # 实测 campplus 中文模型上，同人质心最低 0.68、异人最高 0.42，取中间值
    speaker_match_threshold: float = 0.55
    speaker_sample_count: int = 4
    speaker_sample_seconds: float = 8.0
    # 样本要从足够长的发言里取，太短的片段算出来的声纹不稳
    speaker_min_segment_seconds: float = 12.0

    # 飞书转写的段头带真名，拿来自动给声纹库认人；结果只进待确认队列
    voiceprint_harvest_enabled: bool = True

    # 逐句复核：云端在一次调用内也会把声音接近的人标混，用声纹把明显错的改回来
    speaker_verify_enabled: bool = True
    speaker_verify_min_seconds: float = 3.0
    # 比当前归属像这么多才改判，门槛高一点，宁可漏判也别把对的搅乱
    speaker_verify_margin: float = 0.12
    speaker_verify_concurrency: int = 4

    r2_signed_url_ttl_seconds: int = 7200
    r2_video_crf: int = 32
    r2_video_max_height: int = 720
    r2_video_preset: str = "veryfast"
    # 压缩超时上限（秒）；长课可能很久，默认 6 小时
    r2_video_compress_timeout_seconds: float = 21600.0

    # 导出 PDF/DOCX 水印文案；空字符串表示不加水印
    export_watermark_text: str = ""

    # 检索助手（Claude Agent SDK）。三件套同样留空则回落默认那组
    agent_enabled: bool = True
    agent_base_url: str = ""
    agent_api_key: str = ""
    agent_model: str = ""
    # 一轮问答里允许的工具往返次数
    agent_max_turns: int = 24
    # 同时在跑的 Agent 会话数；每个会话是一个 CLI 子进程
    agent_concurrency: int = 4
    # 每日提问上限，0 表示不限
    agent_daily_quota_anon: int = 20
    agent_daily_quota_key: int = 0
    agent_daily_quota_user: int = 0
    # search 单次最多返回多少条命中
    agent_search_max_results: int = 50

    def _stage_llm(
        self, stage: str, base_url: str, api_key: str, model: str
    ) -> LlmEndpoint:
        raw = {"base_url": base_url, "api_key": api_key, "model": model}
        return LlmEndpoint(
            stage=stage,
            base_url=(base_url.strip() or self.llm_base_url).rstrip("/"),
            api_key=api_key.strip() or self.llm_api_key,
            model=model.strip() or self.llm_model,
            overridden=frozenset(name for name, value in raw.items() if value.strip()),
        )

    @property
    def default_llm(self) -> LlmEndpoint:
        """兜底那组。没自己填三件套的环节都落到这里。"""
        return LlmEndpoint(
            stage="兜底默认",
            base_url=self.llm_base_url.rstrip("/"),
            api_key=self.llm_api_key,
            model=self.llm_model,
            overridden=frozenset(),
        )

    @property
    def summary_llm(self) -> LlmEndpoint:
        return self._stage_llm(
            "纪要成文",
            self.llm_summary_base_url,
            self.llm_summary_api_key,
            self.llm_summary_model,
        )

    @property
    def figure_llm(self) -> LlmEndpoint:
        return self._stage_llm(
            "挑图",
            self.llm_figure_base_url,
            self.llm_figure_api_key,
            self.llm_figure_model,
        )

    @property
    def redact_llm(self) -> LlmEndpoint:
        return self._stage_llm(
            "配图脱敏",
            self.llm_redact_base_url,
            self.llm_redact_api_key,
            self.llm_redact_model,
        )

    @property
    def scene_llm(self) -> LlmEndpoint:
        return self._stage_llm(
            "场景判定",
            self.llm_scene_base_url,
            self.llm_scene_api_key,
            self.llm_scene_model,
        )

    @property
    def ask_llm(self) -> LlmEndpoint:
        return self._stage_llm(
            "划词答疑",
            self.llm_ask_base_url,
            self.llm_ask_api_key,
            self.llm_ask_model,
        )

    @property
    def agent_llm(self) -> LlmEndpoint:
        return self._stage_llm(
            "检索助手",
            self.agent_base_url,
            self.agent_api_key,
            self.agent_model,
        )

    def llm_endpoints(self) -> list[LlmEndpoint]:
        """七组模型出处，顺序即启动日志里打的分工表。"""
        return [
            self.default_llm,
            self.summary_llm,
            self.figure_llm,
            self.redact_llm,
            self.scene_llm,
            self.ask_llm,
            self.agent_llm,
        ]

    @property
    def r2_endpoint(self) -> str:
        account = (self.r2_account_id or "").strip()
        if not account:
            return ""
        return f"https://{account}.r2.cloudflarestorage.com"

    @property
    def frame_burst_offset_list(self) -> list[float]:
        offsets: list[float] = []
        for raw in self.frame_burst_offsets.split(","):
            item = raw.strip()
            if not item:
                continue
            try:
                offsets.append(float(item))
            except ValueError:
                continue
        return offsets or [0.0]


settings = Settings()  # pyright: ignore[reportCallIssue]
