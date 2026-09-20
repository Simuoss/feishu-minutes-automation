import asyncio
import base64
import json
import logging
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlencode

import httpx

from app.core.config import settings
from app.integrations.feishu.user_token_store import FeishuUserTokenStore

logger = logging.getLogger(__name__)

TOKEN_INVALID_CODES = {99991663, 99991664}
# 刷新票进入最后两天就该换，避免等到过期才发现刷不了
REFRESH_SLIDE_WINDOW_SECONDS = 2 * 86400


def refresh_token_is_due(
    refresh_expires_at: float | int | None,
    *,
    now: float | None = None,
    unknown_is_due: bool = False,
) -> bool:
    """refresh 是否该换了。库里到期时间可能是秒或毫秒。"""
    if refresh_expires_at is None:
        return unknown_is_due
    try:
        expires = float(refresh_expires_at)
    except (TypeError, ValueError):
        return unknown_is_due
    if expires > 10_000_000_000:
        expires = expires / 1000.0
    current = time.time() if now is None else now
    return current > expires - REFRESH_SLIDE_WINDOW_SECONDS


def parse_scope_string(scope: str | None) -> set[str]:
    if not scope:
        return set()
    return {part.strip() for part in scope.split() if part.strip()}


def decode_jwt_scope(access_token: str | None) -> str | None:
    if not access_token:
        return None
    parts = access_token.split(".")
    if len(parts) < 2:
        return None
    payload = parts[1]
    padding = (-len(payload)) % 4
    if padding:
        payload += "=" * padding
    try:
        data = json.loads(base64.urlsafe_b64decode(payload))
    except (ValueError, json.JSONDecodeError):
        return None
    scope = data.get("scope")
    return scope if isinstance(scope, str) else None


_REFRESH_LOCKS: dict[int, asyncio.Lock] = {}


def _refresh_lock(user_id: int) -> asyncio.Lock:
    lock = _REFRESH_LOCKS.get(user_id)
    if lock is None:
        lock = asyncio.Lock()
        _REFRESH_LOCKS[user_id] = lock
    return lock


class UserAuthRequiredError(RuntimeError):
    """需要用户 OAuth 授权后才能调用仅支持 user_access_token 的 API。"""


class FeishuUserAuthClient:
    """绑定到具体 user_id 的飞书用户 OAuth / Token 客户端。"""

    def __init__(
        self,
        user_id: int,
        store: FeishuUserTokenStore | None = None,
    ) -> None:
        if user_id is None:
            raise ValueError("FeishuUserAuthClient 必须绑定 user_id")
        self._user_id = int(user_id)
        self._store = store or FeishuUserTokenStore()
        # 进程内短缓存：避免 async 请求里反复 run_async 开线程读 DB
        self._mem_access_token: str | None = None
        self._mem_expires_at: float = 0.0
        self._mem_scope: str | None = None
        self._mem_refresh_token: str | None = None
        self._mem_loaded: bool = False

    @property
    def user_id(self) -> int:
        return self._user_id

    def _cache_from_stored(self, stored: dict[str, Any] | None) -> None:
        self._mem_loaded = True
        if not stored:
            self._mem_access_token = None
            self._mem_expires_at = 0.0
            self._mem_scope = None
            self._mem_refresh_token = None
            return
        self._mem_access_token = stored.get("access_token")
        try:
            self._mem_expires_at = float(stored.get("expires_at") or 0)
        except (TypeError, ValueError):
            self._mem_expires_at = 0.0
        self._mem_scope = stored.get("scope")
        self._mem_refresh_token = stored.get("refresh_token")

    async def _load_stored(self) -> dict[str, Any] | None:
        stored = await self._store.load_async(self._user_id)
        self._cache_from_stored(stored)
        return stored

    def build_authorize_url(
        self,
        state: str = "feishu_minutes",
        *,
        redirect_uri: str | None = None,
        force_consent: bool = False,
    ) -> str:
        params = {
            "client_id": settings.feishu_app_id,
            "redirect_uri": redirect_uri or settings.feishu_oauth_redirect_uri,
            "response_type": "code",
            "state": state,
            "scope": settings.feishu_oauth_scopes,
        }
        if force_consent:
            params["prompt"] = "consent"
        return f"{settings.feishu_oauth_authorize_url}?{urlencode(params)}"

    def clear_authorization(self) -> None:
        self._store.clear(self._user_id)
        self._cache_from_stored(None)

    @staticmethod
    async def exchange_code_stateless(
        code: str, *, redirect_uri: str | None = None
    ) -> dict[str, Any]:
        """换票但不落库：供 SSO 登录先取 open_id 再建号/绑定。"""
        body = {
            "grant_type": "authorization_code",
            "client_id": settings.feishu_app_id,
            "client_secret": settings.feishu_app_secret,
            "code": code,
            "redirect_uri": redirect_uri or settings.feishu_oauth_redirect_uri,
        }
        return await FeishuUserAuthClient._post_token_static(body)

    async def exchange_code(
        self, code: str, *, redirect_uri: str | None = None
    ) -> dict[str, Any]:
        data = await self.exchange_code_stateless(code, redirect_uri=redirect_uri)
        self._persist_token_response(data)
        return data

    def persist_token_response(self, data: dict[str, Any]) -> None:
        self._persist_token_response(data)

    @staticmethod
    async def fetch_user_info(access_token: str) -> dict[str, Any]:
        if not access_token:
            raise RuntimeError("缺少 access_token，无法拉取飞书用户资料")
        url = f"{settings.feishu_api_base.rstrip('/')}/open-apis/authen/v1/user_info"
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.get(
                url,
                headers={"Authorization": f"Bearer {access_token}"},
            )
            try:
                payload = response.json()
            except ValueError as exc:
                logger.error(
                    "飞书 user_info 响应非 JSON status=%s，怀疑网关或端点异常",
                    response.status_code,
                )
                raise RuntimeError(
                    f"拉取飞书用户资料失败 (HTTP {response.status_code})"
                ) from exc
        if payload.get("code") not in (0, None) and "data" not in payload:
            # 部分成功响应 code=0；失败时拒绝
            if payload.get("code") != 0:
                detail = payload.get("msg") or payload.get("error") or payload
                logger.error("拉取飞书用户资料失败：%s", detail)
                raise RuntimeError(f"拉取飞书用户资料失败: {detail}")
        return payload

    async def refresh_access_token(self) -> dict[str, Any]:
        async with _refresh_lock(self._user_id):
            stored = await self._load_stored()
            if not stored or not stored.get("refresh_token"):
                raise UserAuthRequiredError("缺少 refresh_token，请重新登录飞书授权")
            body = {
                "grant_type": "refresh_token",
                "client_id": settings.feishu_app_id,
                "client_secret": settings.feishu_app_secret,
                "refresh_token": stored["refresh_token"],
            }
            try:
                data = await self._post_token(body)
            except Exception:
                latest = await self._load_stored()
                if (
                    latest
                    and latest.get("access_token")
                    and latest.get("refresh_token")
                    and latest.get("refresh_token") != stored.get("refresh_token")
                ):
                    # 别人已经换成功了，用库里的新票，不要报授权失效
                    self._cache_from_stored(latest)
                    return latest
                raise
            self._persist_token_response(data)
            return data

    async def get_user_access_token(self, *, force_refresh: bool = False) -> str:
        if force_refresh:
            await self.refresh_access_token()
            if self._mem_access_token:
                return self._mem_access_token

        now = datetime.now(timezone.utc).timestamp()
        if (
            self._mem_access_token
            and self._mem_expires_at
            and now < self._mem_expires_at - 60
        ):
            return self._mem_access_token

        stored = await self._load_stored()
        if not stored:
            raise UserAuthRequiredError(
                "尚未完成飞书用户授权。搜索妙记列表必须使用 user_access_token，"
                "请访问 /api/v1/auth/feishu/login 完成登录。"
            )

        expires_at = stored.get("expires_at")
        token = stored.get("access_token")
        refresh_expires_at = stored.get("refresh_expires_at")
        refresh_due = bool(
            stored.get("refresh_token")
            and refresh_token_is_due(refresh_expires_at, now=now)
        )
        access_fresh = bool(
            token and expires_at and now < float(expires_at) - 60
        )
        if access_fresh and not refresh_due:
            return token

        if stored.get("refresh_token"):
            refreshed = await self.refresh_access_token()
            access_token = refreshed.get("access_token")
            if access_token:
                return access_token

        if token:
            return token

        raise UserAuthRequiredError("user_access_token 已失效，请重新登录飞书授权")

    def is_authorized(self) -> bool:
        return self._store.is_authorized(self._user_id)

    async def maybe_slide_refresh(self) -> None:
        """刷新票快到期时主动换一轮，让新 refresh 也续上。"""
        stored = await self._load_stored()
        if not stored or not stored.get("refresh_token"):
            return
        if not refresh_token_is_due(stored.get("refresh_expires_at")):
            return
        try:
            await self.refresh_access_token()
        except Exception:
            logger.warning(
                "飞书 refresh 滑动续期失败 user_id=%s，下次拉妙记时再试",
                self._user_id,
                exc_info=True,
            )

    async def auth_status_async(self) -> tuple[bool, list[str], list[str]]:
        """一次异步读库，供 /auth/feishu/status，避免多次 run_async。"""
        stored = await self._load_stored()
        if not stored:
            return False, [], []
        expires_at = stored.get("expires_at")
        now = datetime.now(timezone.utc).timestamp()
        has_access = bool(stored.get("access_token")) and (
            not expires_at or now < float(expires_at) - 60
        )
        authorized = has_access or bool(stored.get("refresh_token") or stored.get("access_token"))
        if not authorized:
            return False, [], []
        if stored.get("scope"):
            granted = parse_scope_string(stored["scope"])
        else:
            granted = parse_scope_string(decode_jwt_scope(stored.get("access_token")))
        configured = parse_scope_string(settings.feishu_oauth_scopes)
        missing = sorted(
            scope
            for scope in configured
            if scope not in granted and scope != "offline_access"
        )
        return True, sorted(granted), missing

    def get_granted_scopes(self) -> set[str]:
        if self._mem_loaded:
            if self._mem_scope:
                return parse_scope_string(self._mem_scope)
            return parse_scope_string(decode_jwt_scope(self._mem_access_token))
        stored = self._store.load(self._user_id)
        self._cache_from_stored(stored)
        if not stored:
            return set()
        if stored.get("scope"):
            return parse_scope_string(stored["scope"])
        return parse_scope_string(decode_jwt_scope(stored.get("access_token")))

    def get_missing_scopes(self) -> list[str]:
        configured = parse_scope_string(settings.feishu_oauth_scopes)
        granted = self.get_granted_scopes()
        return sorted(
            scope
            for scope in configured
            if scope not in granted and scope != "offline_access"
        )

    async def _post_token(self, body: dict[str, Any]) -> dict[str, Any]:
        try:
            return await self._post_token_static(body)
        except RuntimeError:
            logger.error(
                "换取 user_access_token 失败 user_id=%s，该用户无法调用妙记 API 直至重新授权",
                self._user_id,
            )
            raise

    @staticmethod
    async def _post_token_static(body: dict[str, Any]) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                settings.feishu_oauth_token_url,
                json=body,
                headers={"Content-Type": "application/json; charset=utf-8"},
            )
            try:
                payload = response.json()
            except ValueError as exc:
                logger.error(
                    "OAuth 响应非 JSON status=%s body=%s，怀疑网络或端点配置异常",
                    response.status_code,
                    response.text[:300],
                )
                raise RuntimeError(f"OAuth 响应异常 (HTTP {response.status_code})") from exc

        if payload.get("code") != 0:
            detail = (
                payload.get("error_description")
                or payload.get("msg")
                or payload.get("error")
            )
            logger.error(
                "换取 user_access_token 失败 code=%s detail=%s",
                payload.get("code"),
                detail,
            )
            raise RuntimeError(f"OAuth 失败 [{payload.get('code')}]: {detail}")

        if not payload.get("access_token"):
            raise RuntimeError("OAuth 响应缺少 access_token")
        return payload

    def _persist_token_response(self, data: dict[str, Any]) -> None:
        previous = self._store.load(self._user_id) or {}
        expires_in = int(data.get("expires_in", 7200))
        refresh_expires_in = data.get("refresh_token_expires_in") or data.get(
            "refresh_expires_in"
        )
        now = time.time()
        scope = data.get("scope") or decode_jwt_scope(data.get("access_token"))
        new_refresh = data.get("refresh_token") or previous.get("refresh_token")
        if refresh_expires_in:
            refresh_expires_at = now + int(refresh_expires_in)
        elif data.get("refresh_token"):
            # 飞书换发了新 refresh 却没给时长，按 7 天估，总比丢掉强
            refresh_expires_at = now + 604800
        else:
            refresh_expires_at = previous.get("refresh_expires_at")
        record = {
            "access_token": data.get("access_token"),
            "refresh_token": new_refresh,
            "scope": scope or previous.get("scope"),
            "expires_at": now + expires_in,
            "refresh_expires_at": refresh_expires_at,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        last_error: BaseException | None = None
        for attempt in range(3):
            try:
                self._store.save(self._user_id, record)
                self._cache_from_stored(record)
                return
            except Exception as exc:  # noqa: BLE001 — 飞书已换票，必须尽量落库
                last_error = exc
                logger.warning(
                    "飞书新票写入失败，重试 %s/3 user=%s: %s",
                    attempt + 1,
                    self._user_id,
                    exc,
                )
        logger.error(
            "飞书新票未能落库，旧 refresh 已作废 user=%s: %s",
            self._user_id,
            last_error,
        )
        raise UserAuthRequiredError(
            "飞书授权已更新但未能保存，请重新登录飞书"
        ) from last_error
