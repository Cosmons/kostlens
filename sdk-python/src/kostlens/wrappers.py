"""Provider wrappers - the promised 3 lines, now in Python.

    client = wrap_openai(OpenAI(), kostlens, tags={"feature": "chat"})

Token conventions mirror the TypeScript SDK exactly:
- OpenAI: inputTokens=prompt (includes cached subset), cached from
  *_tokens_details, output includes reasoning.
- Anthropic: inputTokens = input + cache_read + cache_creation (three
  disjoint buckets summed), cachedTokens = cache_read only.
- Google: output = candidates + thoughts; cached is a prompt subset.

Streaming is tracked: chunks are relayed untouched through an observing
proxy that fires exactly once at the end (or on error / early break).
The sacred rule applies everywhere: wrapper bugs must never break the
host app - kostlens.track() itself never raises.
"""

from __future__ import annotations

import inspect
import time
from typing import Any, Callable, Dict, Optional

from .client import KostLens


def _is_async_iterable(obj: Any) -> bool:
    return hasattr(type(obj), "__aiter__")


_WRAPPED = "_kostlens_wrapped"

# How each provider names its tiers, mapped onto the ones we price. Read from
# the RESPONSE and never from the request: OpenAI documents that the tier used
# can differ from the one asked for, and `fast` comes back as `priority`.
#
# Names we hold no multiplier for (OpenAI's `scale`, reserved capacity) are
# absent on purpose. A missing tier prices the call at face value, which is
# honest; a guessed multiplier is a number nobody can justify.
#
# `batch` is not reachable from either wrapper: the Batch APIs are separate
# endpoints that take an uploaded file, so that half of the bill arrives
# through the usage connector instead.
_OPENAI_TIERS = {
    "default": "standard",
    "auto": "standard",
    "flex": "flex",
    "priority": "priority",
    "fast": "priority",
}

_ANTHROPIC_TIERS = {
    "standard": "standard",
    "batch": "batch",
    "flex": "flex",
    "flex_discount": "flex",
    "priority": "priority",
    "priority_on_demand": "priority",
    "fast": "fast",
}


def _mark_wrapped(client: Any) -> bool:
    """Marks a provider client as wrapped and reports whether it already was.

    Wrapping replaces `create` in place, so wrapping twice (module
    re-evaluation, hot reload, two modules sharing one client) layers a second
    wrapper over the first and every call gets reported once per layer,
    inflating the customer's spend. The TypeScript SDK guards the same hazard
    with a symbol; this keeps the two SDKs behaving alike.
    """
    if getattr(client, _WRAPPED, False):
        return True
    try:
        setattr(client, _WRAPPED, True)
    except Exception:
        # Slotted or frozen client: wrapping still works, we just can't mark it.
        pass
    return False


def _rejected_injection(error: BaseException) -> bool:
    """True only when the server refused the stream_options WE injected.

    Retrying on 429/500/timeout would fire a second paid completion, so the
    retry is limited to the one failure our own parameter can cause.
    """
    status = getattr(error, "status_code", None) or getattr(error, "status", None)
    if isinstance(status, int) and status not in (400, 422):
        return False
    message = str(error).lower()
    return "stream_options" in message or "include_usage" in message


def _usage_only_chunk(chunk: Any) -> bool:
    """The extra chunk OpenAI appends when include_usage is set.

    It has no choices, so the canonical `chunk.choices[0]` loop in the host's
    code raises on it. It only exists because we asked for it - drop it.
    """
    choices = _get(chunk, "choices", None)
    return (
        choices is not None
        and len(choices) == 0
        and _get(chunk, "usage", None) is not None
    )


def _get(obj: Any, name: str, default: Any = None) -> Any:
    """Attribute-or-key lookup so SDK objects and plain dicts both work."""
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _ms(start: float) -> int:
    return int((time.monotonic() - start) * 1000)


class _ObservedStream:
    """Relays a provider stream untouched while observing every chunk.

    Fires on_end exactly once - at normal exhaustion, on a mid-stream
    error, or when the host abandons the stream early. Extra provider
    attributes (e.g. `.response`) stay reachable via delegation, and
    context-manager usage is forwarded to the inner stream.
    """

    def __init__(
        self,
        inner: Any,
        on_chunk: Callable[[Any], None],
        on_end: Callable[[Optional[BaseException]], None],
        skip_chunk: Optional[Callable[[Any], bool]] = None,
    ) -> None:
        self._inner = inner
        self._on_chunk = on_chunk
        self._on_end = on_end
        self._skip_chunk = skip_chunk
        self._settled = False

    def _settle(self, error: Optional[BaseException]) -> None:
        if self._settled:
            return
        self._settled = True
        try:
            self._on_end(error)
        except Exception:
            pass  # observer bugs must never hurt the host

    def _skip(self, chunk: Any) -> bool:
        if self._skip_chunk is None:
            return False
        try:
            return bool(self._skip_chunk(chunk))
        except Exception:
            return False

    def __iter__(self) -> Any:
        try:
            for chunk in self._inner:
                try:
                    self._on_chunk(chunk)
                except Exception:
                    pass
                if self._skip(chunk):
                    continue
                yield chunk
        except GeneratorExit:
            self._settle(None)  # host stopped early - report what we saw
            raise
        except BaseException as error:
            self._settle(error)
            raise
        finally:
            self._settle(None)

    def __enter__(self) -> "_ObservedStream":
        enter = getattr(self._inner, "__enter__", None)
        if enter is not None:
            enter()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> Any:
        exit_ = getattr(self._inner, "__exit__", None)
        if exit_ is not None:
            return exit_(exc_type, exc, tb)
        return False

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class _AsyncObservedStream(_ObservedStream):
    """Async twin of _ObservedStream, for AsyncOpenAI/AsyncAnthropic.

    Dunder methods are resolved on the type, so `__getattr__` delegation is
    NOT enough for `async for` - the async protocol has to be implemented
    here or the host's await/iteration raises TypeError.
    """

    async def __aiter__(self) -> Any:
        try:
            async for chunk in self._inner:
                try:
                    self._on_chunk(chunk)
                except Exception:
                    pass
                if self._skip(chunk):
                    continue
                yield chunk
        except GeneratorExit:
            self._settle(None)  # host stopped early - report what we saw
            raise
        except BaseException as error:
            self._settle(error)
            raise
        finally:
            self._settle(None)

    async def __aenter__(self) -> "_AsyncObservedStream":
        enter = getattr(self._inner, "__aenter__", None)
        if enter is not None:
            await enter()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> Any:
        exit_ = getattr(self._inner, "__aexit__", None)
        if exit_ is not None:
            return await exit_(exc_type, exc, tb)
        return False


def _observe(
    stream: Any,
    on_chunk: Callable[[Any], None],
    on_end: Callable[[Optional[BaseException]], None],
    skip_chunk: Optional[Callable[[Any], bool]] = None,
) -> Any:
    """Picks the sync or async observer to match the stream we were handed."""
    cls = _AsyncObservedStream if _is_async_iterable(stream) else _ObservedStream
    return cls(stream, on_chunk, on_end, skip_chunk)


def _track_error(
    kostlens: KostLens,
    provider: str,
    model: str,
    start: float,
    error: BaseException,
    tags: Optional[Dict[str, Any]],
    stream: Optional[bool] = None,
) -> None:
    kostlens.track(
        provider=provider,
        model=model,
        latency_ms=_ms(start),
        status="error",
        error_code=type(error).__name__,
        stream=stream,
        tags=tags,
    )


def wrap_openai(
    client: Any,
    kostlens: KostLens,
    *,
    tags: Optional[Dict[str, Any]] = None,
    inject_stream_usage: bool = True,
    provider: str = "openai",
) -> Any:
    """Wraps the `openai` SDK (chat.completions + Responses API).

    Also covers every OpenAI-compatible server (Groq, OpenRouter, DeepSeek,
    Kimi...) - pass `provider="deepseek"` etc. so pricing uses the honest
    label (model names collide across vendors). Chat streaming injects
    stream_options.include_usage unless the caller set their own or opted
    out; if the server rejects the injected param the call is retried once
    WITHOUT it - the host never pays for our injection.
    """
    # Wrapping twice would report every call once per layer. See _mark_wrapped.
    if _mark_wrapped(client):
        return client

    def _track_chat(
        model: str, start: float, usage: Any, stream: Optional[bool], tier: Any = None
    ) -> None:
        kostlens.track(
            provider=provider,
            model=model,
            input_tokens=_get(usage, "prompt_tokens", 0) or 0,
            cached_tokens=_get(_get(usage, "prompt_tokens_details"), "cached_tokens", 0) or 0,
            output_tokens=_get(usage, "completion_tokens", 0) or 0,
            reasoning_tokens=_get(_get(usage, "completion_tokens_details"), "reasoning_tokens", 0)
            or 0,
            tier=_OPENAI_TIERS.get(tier) if isinstance(tier, str) else None,
            latency_ms=_ms(start),
            status="ok",
            stream=stream,
            tags=tags,
        )

    def _track_responses(
        model: str, start: float, usage: Any, stream: Optional[bool], tier: Any = None
    ) -> None:
        kostlens.track(
            provider=provider,
            model=model,
            input_tokens=_get(usage, "input_tokens", 0) or 0,
            cached_tokens=_get(_get(usage, "input_tokens_details"), "cached_tokens", 0) or 0,
            output_tokens=_get(usage, "output_tokens", 0) or 0,
            reasoning_tokens=_get(_get(usage, "output_tokens_details"), "reasoning_tokens", 0)
            or 0,
            tier=_OPENAI_TIERS.get(tier) if isinstance(tier, str) else None,
            latency_ms=_ms(start),
            status="ok",
            stream=stream,
            tags=tags,
        )

    completions = _get(_get(client, "chat"), "completions")
    if completions is not None:
        chat_original = completions.create

        def chat_create(*args: Any, **kwargs: Any) -> Any:
            start = time.monotonic()
            model = kwargs.get("model", "unknown")
            streaming = bool(kwargs.get("stream"))
            injected = streaming and inject_stream_usage and "stream_options" not in kwargs
            call_kwargs = (
                {**kwargs, "stream_options": {"include_usage": True}} if injected else kwargs
            )

            state: Dict[str, Any] = {"model": model, "usage": None, "tier": None}

            def on_chunk(chunk: Any) -> None:
                resolved = _get(chunk, "model")
                if resolved:
                    state["model"] = resolved
                # Top level, not inside usage, and on every chunk: the last one
                # carrying it wins, the same way the model does.
                tier = _get(chunk, "service_tier")
                if tier:
                    state["tier"] = tier
                usage = _get(chunk, "usage")
                if usage is not None:
                    state["usage"] = usage  # final chunk carries the totals

            def on_end(error: Optional[BaseException]) -> None:
                if error is not None:
                    _track_error(
                        kostlens, provider, state["model"], start, error, tags, stream=True
                    )
                    return
                _track_chat(state["model"], start, state["usage"], stream=True, tier=state.get("tier"))

            def finish(result: Any) -> Any:
                if streaming:
                    return _observe(
                        result, on_chunk, on_end, _usage_only_chunk if injected else None
                    )
                _track_chat(
                    _get(result, "model") or model,
                    start,
                    _get(result, "usage"),
                    None,
                    tier=_get(result, "service_tier"),
                )
                return result

            def fail(error: BaseException) -> None:
                _track_error(
                    kostlens, provider, model, start, error, tags, stream=streaming or None
                )

            async def resolve(awaitable: Any) -> Any:
                # Async clients raise at await time, not at call time.
                try:
                    return finish(await awaitable)
                except Exception as error:
                    if injected and _rejected_injection(error):
                        try:
                            return finish(await chat_original(*args, **kwargs))
                        except Exception as retry_error:
                            fail(retry_error)
                            raise
                    fail(error)
                    raise

            try:
                result = chat_original(*args, **call_kwargs)
            except Exception as error:
                # Retry clean ONLY when the server refused OUR parameter.
                if injected and _rejected_injection(error):
                    try:
                        result = chat_original(*args, **kwargs)
                    except Exception as retry_error:
                        fail(retry_error)
                        raise
                else:
                    fail(error)
                    raise

            return resolve(result) if inspect.isawaitable(result) else finish(result)

        completions.create = chat_create

    responses = _get(client, "responses")
    if responses is not None:
        responses_original = responses.create

        def responses_create(*args: Any, **kwargs: Any) -> Any:
            start = time.monotonic()
            model = kwargs.get("model", "unknown")
            streaming = bool(kwargs.get("stream"))

            if streaming:
                state: Dict[str, Any] = {"model": model, "usage": None}

                def on_chunk(chunk: Any) -> None:
                    # Terminal events (response.completed) embed the response.
                    response = _get(chunk, "response")
                    if response is not None:
                        resolved = _get(response, "model")
                        if resolved:
                            state["model"] = resolved
                        usage = _get(response, "usage")
                        if usage is not None:
                            state["usage"] = usage

                def on_end(error: Optional[BaseException]) -> None:
                    if error is not None:
                        _track_error(
                            kostlens, provider, state["model"], start, error, tags, stream=True
                        )
                        return
                    _track_responses(
                        state["model"], start, state["usage"], stream=True, tier=state.get("tier")
                    )

                async def resolve_stream(awaitable: Any) -> Any:
                    try:
                        return _observe(await awaitable, on_chunk, on_end)
                    except Exception as error:
                        _track_error(kostlens, provider, model, start, error, tags, stream=True)
                        raise

                try:
                    stream = responses_original(*args, **kwargs)
                except Exception as error:
                    _track_error(kostlens, provider, model, start, error, tags, stream=True)
                    raise
                if inspect.isawaitable(stream):
                    return resolve_stream(stream)
                return _observe(stream, on_chunk, on_end)

            def finish_response(response: Any) -> Any:
                _track_responses(
                    _get(response, "model") or model, start, _get(response, "usage"), None
                )
                return response

            async def resolve_response(awaitable: Any) -> Any:
                try:
                    return finish_response(await awaitable)
                except Exception as error:
                    _track_error(kostlens, provider, model, start, error, tags)
                    raise

            try:
                response = responses_original(*args, **kwargs)
            except Exception as error:
                _track_error(kostlens, provider, model, start, error, tags)
                raise
            if inspect.isawaitable(response):
                return resolve_response(response)
            return finish_response(response)

        responses.create = responses_create

    return client


def wrap_anthropic(
    client: Any,
    kostlens: KostLens,
    *,
    tags: Optional[Dict[str, Any]] = None,
) -> Any:
    """Wraps `anthropic` (messages.create, streaming included)."""
    # Wrapping twice would report every call once per layer. See _mark_wrapped.
    if _mark_wrapped(client):
        return client

    def _track(model: str, start: float, usage: Any, output: int, stream: Optional[bool]) -> None:
        cache_read = _get(usage, "cache_read_input_tokens", 0) or 0
        cache_creation = _get(usage, "cache_creation_input_tokens", 0) or 0
        # The long-lived slice, when the response splits it out. The short slice
        # is whatever the total has left, so an older response carrying only the
        # flat number lands entirely on the five-minute rate, which is both the
        # default and the safe assumption.
        write_1h = _get(_get(usage, "cache_creation"), "ephemeral_1h_input_tokens", 0) or 0
        write_5m = max(0, cache_creation - write_1h)
        kostlens.track(
            provider="anthropic",
            model=model,
            input_tokens=(_get(usage, "input_tokens", 0) or 0) + cache_read + cache_creation,
            cached_tokens=cache_read,
            # Carried through as a WRITE. Anthropic bills a cache write above
            # the input rate, so folding it into plain input prices it cheap
            # and understates the bill of everyone using prompt caching.
            cache_write_tokens=write_5m,
            cache_write_1h_tokens=write_1h,
            # Fast mode doubles the rate on Opus, batch halves it. Reporting a
            # fast call as standard understates the bill by half.
            tier=_ANTHROPIC_TIERS.get(_get(usage, "service_tier"))
            if isinstance(_get(usage, "service_tier"), str)
            else None,
            output_tokens=output,
            latency_ms=_ms(start),
            status="ok",
            stream=stream,
            tags=tags,
        )

    messages = _get(client, "messages")
    original = messages.create

    def create(*args: Any, **kwargs: Any) -> Any:
        start = time.monotonic()
        model = kwargs.get("model", "unknown")

        if kwargs.get("stream"):
            state: Dict[str, Any] = {"model": model, "usage": None, "output": None}

            def on_chunk(chunk: Any) -> None:
                message = _get(chunk, "message")
                if message is not None and _get(message, "usage") is not None:
                    state["usage"] = _get(message, "usage")
                    resolved = _get(message, "model")
                    if resolved:
                        state["model"] = resolved
                delta_usage = _get(chunk, "usage")
                if delta_usage is not None and _get(delta_usage, "output_tokens") is not None:
                    state["output"] = _get(delta_usage, "output_tokens")  # cumulative - last wins

            def on_end(error: Optional[BaseException]) -> None:
                if error is not None:
                    _track_error(
                        kostlens, "anthropic", state["model"], start, error, tags, stream=True
                    )
                    return
                usage = state["usage"]
                output = state["output"]
                if output is None:
                    output = _get(usage, "output_tokens", 0) or 0
                _track(state["model"], start, usage, output, stream=True)

            async def resolve_stream(awaitable: Any) -> Any:
                try:
                    return _observe(await awaitable, on_chunk, on_end)
                except Exception as error:
                    _track_error(kostlens, "anthropic", model, start, error, tags, stream=True)
                    raise

            try:
                stream = original(*args, **kwargs)
            except Exception as error:
                _track_error(kostlens, "anthropic", model, start, error, tags, stream=True)
                raise
            if inspect.isawaitable(stream):
                return resolve_stream(stream)
            return _observe(stream, on_chunk, on_end)

        def finish(response: Any) -> Any:
            usage = _get(response, "usage")
            _track(
                _get(response, "model") or model,
                start,
                usage,
                _get(usage, "output_tokens", 0) or 0,
                None,
            )
            return response

        async def resolve(awaitable: Any) -> Any:
            try:
                return finish(await awaitable)
            except Exception as error:
                _track_error(kostlens, "anthropic", model, start, error, tags)
                raise

        try:
            response = original(*args, **kwargs)
        except Exception as error:
            _track_error(kostlens, "anthropic", model, start, error, tags)
            raise
        return resolve(response) if inspect.isawaitable(response) else finish(response)

    messages.create = create
    return client


def wrap_google_genai(
    client: Any,
    kostlens: KostLens,
    *,
    tags: Optional[Dict[str, Any]] = None,
) -> Any:
    """Wraps `google-genai` (models.generate_content + generate_content_stream)."""
    # Wrapping twice would report every call once per layer. See _mark_wrapped.
    if _mark_wrapped(client):
        return client

    def _track(model: str, start: float, usage: Any, stream: Optional[bool]) -> None:
        thoughts = _get(usage, "thoughts_token_count", 0) or 0
        kostlens.track(
            provider="google",
            model=model,
            input_tokens=_get(usage, "prompt_token_count", 0) or 0,
            cached_tokens=_get(usage, "cached_content_token_count", 0) or 0,
            output_tokens=(_get(usage, "candidates_token_count", 0) or 0) + thoughts,
            reasoning_tokens=thoughts,
            latency_ms=_ms(start),
            status="ok",
            stream=stream,
            tags=tags,
        )

    models = _get(client, "models")
    original = models.generate_content

    def generate_content(*args: Any, **kwargs: Any) -> Any:
        start = time.monotonic()
        model = kwargs.get("model", "unknown")
        try:
            response = original(*args, **kwargs)
        except Exception as error:
            _track_error(kostlens, "google", model, start, error, tags)
            raise
        _track(model, start, _get(response, "usage_metadata"), None)
        return response

    models.generate_content = generate_content

    original_stream = _get(models, "generate_content_stream")
    if original_stream is not None:

        def generate_content_stream(*args: Any, **kwargs: Any) -> Any:
            start = time.monotonic()
            model = kwargs.get("model", "unknown")
            try:
                stream = original_stream(*args, **kwargs)
            except Exception as error:
                _track_error(kostlens, "google", model, start, error, tags, stream=True)
                raise

            state: Dict[str, Any] = {"usage": None}

            def on_chunk(chunk: Any) -> None:
                # Gemini repeats usage_metadata as it firms up - last wins.
                usage = _get(chunk, "usage_metadata")
                if usage is not None:
                    state["usage"] = usage

            def on_end(error: Optional[BaseException]) -> None:
                if error is not None:
                    _track_error(kostlens, "google", model, start, error, tags, stream=True)
                    return
                _track(model, start, state["usage"], stream=True)

            return _ObservedStream(stream, on_chunk, on_end)

        models.generate_content_stream = generate_content_stream

    return client
