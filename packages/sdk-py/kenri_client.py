"""Zero-dependency Python SDK for the Kenri Tier 1 Stateless API."""

from __future__ import annotations

import asyncio
from datetime import timezone
from email.utils import parsedate_to_datetime
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, TypedDict

RETRYABLE_STATUSES = frozenset({429, 503})
MAX_RETRY_AFTER_SECONDS = 10.0


class PaginationMeta(TypedDict):
    total: int
    page: int
    per_page: int
    total_pages: int


class SchemeListResponse(TypedDict):
    data: list[dict[str, Any]]
    meta: PaginationMeta


class Decision(TypedDict, total=False):
    scheme_id: str
    version: str
    status: str
    as_of: str
    outcome: str
    missing_inputs: list[str]
    criteria: list[dict[str, Any]]
    verify: list[dict[str, Any]]
    hints: list[dict[str, Any]]
    assurance: str
    rulepack_digest: str
    decision_digest: str


class EvaluateResponse(TypedDict):
    data: Decision


class ScreenResponse(TypedDict):
    data: list[Decision]


class KenriApiError(Exception):
    def __init__(self, status: int, code: str, message: str, details: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.details = details


def _validate_base_url(base_url: str) -> str:
    if not isinstance(base_url, str) or not base_url.strip():
        raise ValueError("base_url must be a non-empty http or https URL")
    trimmed = base_url.strip().rstrip("/")
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"unsupported base_url scheme: {parsed.scheme!r}")
    if not parsed.netloc or not parsed.hostname:
        raise ValueError("base_url must include a valid hostname")
    return trimmed


def _parse_retry_after_seconds(header: str | None) -> float | None:
    if not header:
        return None
    trimmed = header.strip()
    if not trimmed:
        return None
    try:
        seconds = float(trimmed)
    except ValueError:
        try:
            retry_at = parsedate_to_datetime(trimmed)
        except (TypeError, ValueError, OverflowError):
            return None
        if retry_at is None:
            return None
        if retry_at.tzinfo is None:
            retry_at = retry_at.replace(tzinfo=timezone.utc)
        remaining = retry_at.timestamp() - time.time()
        return max(0.0, min(remaining, MAX_RETRY_AFTER_SECONDS))
    if not math.isfinite(seconds) or seconds < 0:
        return None
    return min(seconds, MAX_RETRY_AFTER_SECONDS)


def _normalize_max_retries(value: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("max_retries must be a non-negative integer")
    return value


class KenriClient:
    def __init__(
        self,
        base_url: str,
        timeout: float = 10.0,
        max_retries: int = 2,
        retry_base_delay: float = 0.1,
        max_retry_delay: float = 2.0,
    ) -> None:
        self.base_url = _validate_base_url(base_url)
        self.timeout = timeout
        self.max_retries = _normalize_max_retries(max_retries)
        self.retry_base_delay = max(0.0, float(retry_base_delay))
        self.max_retry_delay = max(0.0, float(max_retry_delay))

    def _request(
        self,
        path: str,
        method: str = "GET",
        payload: dict[str, Any] | None = None,
        max_retries: int | None = None,
    ) -> Any:
        retries = self.max_retries if max_retries is None else _normalize_max_retries(max_retries)
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}

        for attempt in range(retries + 1):
            req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    status = getattr(resp, "status", 200)
                    try:
                        raw = resp.read().decode("utf-8")
                        return json.loads(raw)
                    except (UnicodeDecodeError, ValueError) as exc:
                        raise KenriApiError(
                            status,
                            "invalid_json",
                            "expected a valid UTF-8 JSON response body",
                        ) from exc
            except urllib.error.HTTPError as exc:
                if exc.code in RETRYABLE_STATUSES and attempt < retries:
                    retry_header = exc.headers.get("Retry-After") if exc.headers else None
                    try:
                        exc.close()
                    except Exception:
                        pass
                    delay = _parse_retry_after_seconds(retry_header)
                    if delay is None:
                        delay = min(self.retry_base_delay * (2**attempt), self.max_retry_delay)
                    if delay > 0:
                        time.sleep(delay)
                    continue

                raw = exc.read().decode("utf-8", "replace")
                # A proxy or gateway can answer with plain text or HTML, so a body that
                # is not the API's JSON error still becomes a KenriApiError: the caller
                # gets the status and code instead of a JSONDecodeError.
                # The body may also be valid JSON that is not an object ([], null, 42,
                # "text"), so only read "error" from a dict.
                try:
                    parsed = json.loads(raw) if raw else None
                except ValueError:
                    parsed = None
                err = parsed.get("error") if isinstance(parsed, dict) else None
                if not isinstance(err, dict):
                    err = {}
                raise KenriApiError(
                    exc.code,
                    err.get("code", "unknown_error"),
                    err.get("message", str(exc)),
                    err.get("details"),
                ) from exc

    def list_schemes(
        self,
        jurisdiction: str = "",
        category: str = "",
        q: str = "",
        page: int = 1,
        per_page: int = 20,
    ) -> SchemeListResponse:
        params = urllib.parse.urlencode(
            {
                k: v
                for k, v in {
                    "jurisdiction": jurisdiction,
                    "category": category,
                    "q": q,
                    "page": page,
                    "per_page": per_page,
                }.items()
                if v is not None and v != ""
            }
        )
        return self._request(f"/v1/schemes?{params}" if params else "/v1/schemes")

    def get_scheme_versions(self, scheme_id: str) -> Any:
        return self._request(f"/v1/schemes/{urllib.parse.quote(scheme_id, safe='')}/versions")

    def evaluate(
        self,
        rulepack: dict[str, Any],
        inputs: dict[str, Any],
        as_of: str,
        *,
        include_hints: bool | None = None,
        provenances: dict[str, str] | None = None,
    ) -> EvaluateResponse:
        if provenances is not None:
            raise ValueError("provenances is not supported without a server-verified trust source")
        payload: dict[str, Any] = {"rulepack": rulepack, "inputs": inputs, "as_of": as_of}
        if include_hints is not None:
            payload["include_hints"] = include_hints
        return self._request("/v1/evaluate", method="POST", payload=payload)

    def screen(
        self,
        rulepacks: list[dict[str, Any]],
        inputs: dict[str, Any],
        as_of: str,
        *,
        include_hints: bool | None = None,
        provenances: dict[str, str] | None = None,
        jurisdiction: str = "",
    ) -> ScreenResponse:
        if provenances is not None:
            raise ValueError("provenances is not supported without a server-verified trust source")
        payload: dict[str, Any] = {"rulepacks": rulepacks, "inputs": inputs, "as_of": as_of}
        if jurisdiction:
            payload["jurisdiction"] = jurisdiction
        if include_hints is not None:
            payload["include_hints"] = include_hints
        return self._request("/v1/screen", method="POST", payload=payload)

    def generate_packet(
        self,
        scheme_id: str,
        version: str,
        inputs: dict[str, Any],
        as_of: str,
        consent: bool,
    ) -> Any:
        return self._request(
            "/v1/packets",
            method="POST",
            payload={
                "scheme_id": scheme_id,
                "version": version,
                "inputs": inputs,
                "as_of": as_of,
                "consent": consent,
            },
        )


class AsyncClient:
    """Zero-dependency async wrapper around KenriClient using asyncio.to_thread."""

    def __init__(
        self,
        base_url: str,
        timeout: float = 10.0,
        max_retries: int = 2,
        retry_base_delay: float = 0.1,
        max_retry_delay: float = 2.0,
    ) -> None:
        self._sync = KenriClient(
            base_url,
            timeout=timeout,
            max_retries=max_retries,
            retry_base_delay=retry_base_delay,
            max_retry_delay=max_retry_delay,
        )
        self.base_url = self._sync.base_url
        self.timeout = self._sync.timeout
        self._closed = False

    async def __aenter__(self) -> AsyncClient:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()

    async def close(self) -> None:
        self._closed = True

    def _ensure_open(self) -> None:
        if self._closed:
            raise RuntimeError("AsyncClient is closed")

    async def list_schemes(
        self,
        jurisdiction: str = "",
        category: str = "",
        q: str = "",
        page: int = 1,
        per_page: int = 20,
    ) -> SchemeListResponse:
        self._ensure_open()
        return await asyncio.to_thread(
            self._sync.list_schemes,
            jurisdiction=jurisdiction,
            category=category,
            q=q,
            page=page,
            per_page=per_page,
        )

    async def get_scheme_versions(self, scheme_id: str) -> Any:
        self._ensure_open()
        return await asyncio.to_thread(self._sync.get_scheme_versions, scheme_id)

    async def evaluate(
        self,
        rulepack: dict[str, Any],
        inputs: dict[str, Any],
        as_of: str,
        *,
        include_hints: bool | None = None,
        provenances: dict[str, str] | None = None,
    ) -> EvaluateResponse:
        self._ensure_open()
        return await asyncio.to_thread(
            self._sync.evaluate,
            rulepack,
            inputs,
            as_of,
            include_hints=include_hints,
            provenances=provenances,
        )

    async def screen(
        self,
        rulepacks: list[dict[str, Any]],
        inputs: dict[str, Any],
        as_of: str,
        *,
        include_hints: bool | None = None,
        provenances: dict[str, str] | None = None,
        jurisdiction: str = "",
    ) -> ScreenResponse:
        self._ensure_open()
        return await asyncio.to_thread(
            self._sync.screen,
            rulepacks,
            inputs,
            as_of,
            include_hints=include_hints,
            provenances=provenances,
            jurisdiction=jurisdiction,
        )

    async def generate_packet(
        self,
        scheme_id: str,
        version: str,
        inputs: dict[str, Any],
        as_of: str,
        consent: bool,
    ) -> Any:
        self._ensure_open()
        return await asyncio.to_thread(
            self._sync.generate_packet,
            scheme_id,
            version,
            inputs,
            as_of,
            consent,
        )
