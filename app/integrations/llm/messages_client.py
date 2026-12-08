import asyncio
import base64
import json
import logging
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

import httpx

from app.core import runtime_config
from app.core.config import LlmEndpoint, settings

logger = logging.getLogger(__name__)

# 429 是并发排队被拒，5xx 多为服务端瞬时故障，两类都值得退避重试
RETRYABLE_STATUS = {429, 500, 502, 503, 504, 529}

STOP_REASON_TRUNCATED = "max_tokens"

# Anthropic Messages 必传 max_tokens；Step Plan 文档给出的上限是 250K
PLATFORM_MAX_OUTPUT_TOKENS = 250_000

# OpenCode（Go / Zen）的网关要求每次请求带 x-opencode-session，缺了直接 400 MissingSessionID；
# 官方也要求客户端用自己的 User-Agent，而不是 HTTP 库的默认名
OPENCODE_HOST_MARKER = "opencode.ai"
OPENCODE_USER_AGENT = "feishu-minutes-automation/1.0"


def is_opencode(base_url: str) -> bool:
    return OPENCODE_HOST_MARKER in base_url.lower()


def provider_headers(base_url: str) -> dict[str, str]:
    """各家网关各自要求的额外请求头；不认识的地址一个都不加，免得带给无关的供应商。"""
    if is_opencode(base_url):
        return {
            "x-opencode-session": uuid.uuid4().hex,
            "user-agent": OPENCODE_USER_AGENT,
        }
    return {}


class LlmRequestError(RuntimeError):
    """调用大模型失败，且已用尽重试次数。"""

    def __init__(self, message: str, *, status_code: int | None = None, attempts: int = 0) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.attempts = attempts


class _RetryableError(Exception):
    """单次请求失败，但值得退避后重试。"""

    def __init__(self, status_code: int | None, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


@dataclass
class LlmCompletion:
    text: str
    input_tokens: int
    output_tokens: int
    stop_reason: str | None
    attempts: int
    elapsed_seconds: float
    thinking: str = ""
    has_thinking: bool = False

    @property
    def truncated(self) -> bool:
        return self.stop_reason == STOP_REASON_TRUNCATED


@dataclass
class LlmImage:
    """随请求一起发给模型的图片。"""

    data: bytes
    media_type: str = "image/jpeg"

    def to_block(self) -> dict[str, Any]:
        return {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": self.media_type,
                "data": base64.b64encode(self.data).decode(),
            },
        }


class LlmClient(Protocol):
    """业务侧依赖的最小模型接口，便于替换实现或在测试中注入假模型。"""

    async def complete(
        self,
        system_prompt: str,
        user_content: str,
        *,
        images: list[LlmImage] | None = None,
        max_tokens: int | None = None,
        max_attempts: int | None = None,
        on_attempt: Callable[[int, int], None] | None = None,
        on_delta: Callable[[str], None] | None = None,
        on_restart: Callable[[], None] | None = None,
    ) -> LlmCompletion: ...

    async def complete_messages(
        self,
        system_prompt: str,
        messages: list[dict[str, Any]],
        *,
        max_tokens: int | None = None,
        max_attempts: int | None = None,
        effort: str | None = None,
        on_attempt: Callable[[int, int], None] | None = None,
        on_delta: Callable[[str], None] | None = None,
        on_thinking_start: Callable[[], None] | None = None,
        on_thinking_delta: Callable[[str], None] | None = None,
        on_restart: Callable[[], None] | None = None,
    ) -> LlmCompletion: ...


class AnthropicMessagesClient:
    """Anthropic Messages API 兼容客户端（当前对接阶跃星辰）。

    统一走流式：一方面长文本生成可以边生成边展示，另一方面服务端在长任务上
    5xx 概率明显偏高，流式能更早发现连接中断。
    """

    def __init__(
        self,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
    ) -> None:
        self._base_url = (base_url or settings.llm_base_url).rstrip("/")
        self._api_key = api_key or settings.llm_api_key
        self._model = model or settings.llm_model

    @classmethod
    def for_stage(cls, endpoint: LlmEndpoint) -> "AnthropicMessagesClient":
        """按某个环节的三件套建客户端。

        走这条路调用点就没机会只取其中一两样，不会出现拿 A 家的密钥打 B 家地址。
        """
        return cls(
            base_url=endpoint.base_url,
            api_key=endpoint.api_key,
            model=endpoint.model,
        )

    @property
    def model(self) -> str:
        return self._model

    async def complete(
        self,
        system_prompt: str,
        user_content: str,
        *,
        images: list[LlmImage] | None = None,
        max_tokens: int | None = None,
        max_attempts: int | None = None,
        on_attempt: Callable[[int, int], None] | None = None,
        on_delta: Callable[[str], None] | None = None,
        on_restart: Callable[[], None] | None = None,
    ) -> LlmCompletion:
        """单轮补全；images 非空时按多模态发送（图在文前）。"""
        content: str | list[dict[str, Any]] = user_content
        if images:
            content = [image.to_block() for image in images]
            content.append({"type": "text", "text": user_content})
        return await self.complete_messages(
            system_prompt,
            [{"role": "user", "content": content}],
            max_tokens=max_tokens,
            max_attempts=max_attempts,
            on_attempt=on_attempt,
            on_delta=on_delta,
            on_restart=on_restart,
        )

    async def complete_messages(
        self,
        system_prompt: str,
        messages: list[dict[str, Any]],
        *,
        max_tokens: int | None = None,
        max_attempts: int | None = None,
        effort: str | None = None,
        on_attempt: Callable[[int, int], None] | None = None,
        on_delta: Callable[[str], None] | None = None,
        on_thinking_start: Callable[[], None] | None = None,
        on_thinking_delta: Callable[[str], None] | None = None,
        on_restart: Callable[[], None] | None = None,
    ) -> LlmCompletion:
        """多轮流式补全；messages 为 Anthropic 格式 role/content 列表。"""
        if not self._api_key:
            raise LlmRequestError("未配置 LLM_API_KEY，无法调用大模型")
        if not messages:
            raise LlmRequestError("messages 不能为空")

        attempts_limit = max_attempts or runtime_config.get_int("LLM_MAX_ATTEMPTS", 5)
        payload: dict[str, Any] = {
            "model": self._model,
            "system": system_prompt,
            "messages": messages,
            "stream": True,
        }
        limit = self._output_limit(max_tokens)
        if limit is not None:
            payload["max_tokens"] = limit
        # Step Plan：output_config.effort = low|medium|high；勿传 Anthropic thinking 字段
        effort_norm = (effort or "").strip().lower()
        if effort_norm in {"low", "medium", "high"}:
            payload["output_config"] = {"effort": effort_norm}
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "x-api-key": self._api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            # 同一次调用的几次重试共用一个会话号，网关据此把它们路由到同一处
            **provider_headers(self._base_url),
        }

        started = time.perf_counter()
        last_status: int | None = None
        last_detail = ""

        for attempt in range(1, attempts_limit + 1):
            if on_attempt is not None:
                on_attempt(attempt, attempts_limit)

            received_any = False

            def track_delta(chunk: str) -> None:
                nonlocal received_any
                received_any = True
                if on_delta is not None:
                    on_delta(chunk)

            def track_thinking_start() -> None:
                nonlocal received_any
                received_any = True
                if on_thinking_start is not None:
                    on_thinking_start()

            def track_thinking_delta(chunk: str) -> None:
                nonlocal received_any
                received_any = True
                if on_thinking_delta is not None:
                    on_thinking_delta(chunk)

            try:
                from app.service.llm_call_pool import llm_call_pool

                async with llm_call_pool.slot():
                    return await self._stream_once(
                        payload,
                        headers,
                        track_delta,
                        attempt,
                        started,
                        on_thinking_start=track_thinking_start,
                        on_thinking_delta=track_thinking_delta,
                    )
            except _RetryableError as exc:
                last_status, last_detail = exc.status_code, exc.detail
                logger.warning(
                    "大模型调用暂时失败 status=%s（第 %d/%d 次），怀疑服务端瞬时故障或并发超限。详情: %s",
                    exc.status_code,
                    attempt,
                    attempts_limit,
                    exc.detail,
                )
            except httpx.TimeoutException as exc:
                last_status, last_detail = None, f"请求超时: {exc}"
                logger.warning(
                    "大模型流中断超时（第 %d/%d 次），怀疑模型侧长时间无输出，读超时阈值 %.0fs",
                    attempt,
                    attempts_limit,
                    runtime_config.get_float("LLM_TIMEOUT_SECONDS", 600.0),
                )
            except httpx.HTTPError as exc:
                last_status, last_detail = None, f"连接错误: {exc}"
                logger.warning(
                    "大模型连接异常（第 %d/%d 次），怀疑网络抖动或服务端提前断流: %s",
                    attempt,
                    attempts_limit,
                    exc,
                )

            if received_any and on_restart is not None:
                on_restart()

            if attempt < attempts_limit:
                backoff = min(20 * attempt, 120)
                logger.info(
                    "大模型将在 %ds 后重试（第 %d/%d 次）",
                    backoff,
                    attempt + 1,
                    attempts_limit,
                )
                await asyncio.sleep(backoff)

        elapsed = time.perf_counter() - started
        logger.error(
            "大模型重试 %d 次后仍失败，累计耗时 %.0fs，怀疑模型服务处于故障期。最后一次: status=%s %s",
            attempts_limit,
            elapsed,
            last_status,
            last_detail,
        )
        raise LlmRequestError(
            f"模型服务连续 {attempts_limit} 次不可用，最后一次 status={last_status}",
            status_code=last_status,
            attempts=attempts_limit,
        )

    def _output_limit(self, max_tokens: int | None) -> int | None:
        """
        返回要写进请求的 max_tokens；None 表示整个字段都不传（真正不设上限）。
        OpenCode 不传也能正常出结果，所以对它不限制，连各环节写死的小上限也一并忽略；
        只有后台把 LLM_MAX_TOKENS 显式设成正数时才照办。
        其他供应商沿用 Anthropic 协议的硬要求：必须有值，没配就用平台上限。
        """
        if is_opencode(self._base_url):
            configured = runtime_config.get_int("LLM_MAX_TOKENS", 0)
            return configured if configured > 0 else None
        return self._resolve_max_tokens(max_tokens)

    @staticmethod
    def _resolve_max_tokens(max_tokens: int | None) -> int:
        """解析输出上限：显式值优先；配置为 0/负数视为不限制，改用平台上限。"""
        value = (
            runtime_config.get_int("LLM_MAX_TOKENS", 0)
            if max_tokens is None
            else max_tokens
        )
        if value <= 0:
            return PLATFORM_MAX_OUTPUT_TOKENS
        return value

    async def _stream_once(
        self,
        payload: dict[str, Any],
        headers: dict[str, str],
        on_delta: Callable[[str], None],
        attempt: int,
        started: float,
        *,
        on_thinking_start: Callable[[], None] | None = None,
        on_thinking_delta: Callable[[str], None] | None = None,
    ) -> LlmCompletion:
        text_parts: list[str] = []
        thinking_parts: list[str] = []
        has_thinking = False
        input_tokens = 0
        output_tokens = 0
        stop_reason: str | None = None

        timeout = httpx.Timeout(
            connect=30.0,
            read=runtime_config.get_float("LLM_TIMEOUT_SECONDS", 600.0),
            write=60.0,
            pool=30.0,
        )

        async with (
            httpx.AsyncClient(timeout=timeout) as client,
            client.stream(
                "POST",
                f"{self._base_url}/v1/messages",
                headers=headers,
                json=payload,
            ) as response,
        ):
            if response.status_code != 200:
                body = (await response.aread()).decode("utf-8", errors="replace")[:500]
                if response.status_code in RETRYABLE_STATUS:
                    raise _RetryableError(response.status_code, body)
                logger.error(
                    "纪要生成被模型服务拒绝 status=%s，非瞬时故障不再重试，"
                    "怀疑密钥失效、模型名错误或请求超出配额。响应: %s",
                    response.status_code,
                    body,
                )
                raise LlmRequestError(
                    f"模型服务返回 {response.status_code}: {body}",
                    status_code=response.status_code,
                    attempts=attempt,
                )

            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                raw = line[5:].strip()
                if not raw or raw == "[DONE]":
                    continue

                try:
                    event: dict[str, Any] = json.loads(raw)
                except json.JSONDecodeError:
                    logger.warning(
                        "模型流式响应出现无法解析的数据行，已跳过，怀疑上游分片被截断。原始内容: %s",
                        raw[:200],
                    )
                    continue

                event_type = event.get("type")
                if event_type == "content_block_start":
                    block = event.get("content_block") or {}
                    if block.get("type") == "thinking":
                        has_thinking = True
                        if on_thinking_start is not None:
                            on_thinking_start()
                        seed = block.get("thinking") or ""
                        if seed:
                            thinking_parts.append(str(seed))
                            if on_thinking_delta is not None:
                                on_thinking_delta(str(seed))
                elif event_type == "content_block_delta":
                    delta = event.get("delta") or {}
                    dtype = (delta.get("type") or "").strip()
                    if dtype == "thinking_delta" or "thinking" in delta:
                        has_thinking = True
                        chunk = delta.get("thinking") or ""
                        if chunk:
                            thinking_parts.append(str(chunk))
                            if on_thinking_delta is not None:
                                on_thinking_delta(str(chunk))
                    else:
                        chunk = delta.get("text") or ""
                        if chunk:
                            text_parts.append(chunk)
                            on_delta(chunk)
                elif event_type == "message_start":
                    usage = (event.get("message") or {}).get("usage") or {}
                    input_tokens = int(usage.get("input_tokens", 0))
                elif event_type == "message_delta":
                    stop_reason = (event.get("delta") or {}).get("stop_reason") or stop_reason
                    output_tokens = int(
                        (event.get("usage") or {}).get("output_tokens", output_tokens)
                    )
                elif event_type == "error":
                    raise _RetryableError(None, str(event.get("error"))[:500])

        text = "".join(text_parts)
        if not text.strip():
            raise _RetryableError(None, "模型流式返回结束但正文为空")

        return LlmCompletion(
            text=text,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            stop_reason=stop_reason,
            attempts=attempt,
            elapsed_seconds=time.perf_counter() - started,
            thinking="".join(thinking_parts).strip(),
            has_thinking=has_thinking,
        )
