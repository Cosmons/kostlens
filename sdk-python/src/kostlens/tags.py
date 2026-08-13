"""Per-request tags, without wrapping a new client for every request.

THE PROBLEM THIS SOLVES. Tags used to live only where the client is wrapped.
That is right for ``feature``, which is decided per module and never changes,
and wrong for ``endUserId``, which changes on every request. The only way to
vary it was to build a fresh client inside the handler, because the wrapper
deliberately refuses to wrap the same instance twice: a second wrap would
report every call once per layer and double the customer's spend.

So the guard that stops double counting is the same guard that made
per-customer attribution awkward, in the product whose entire promise IS
per-customer attribution. A nightly job looping over ten thousand accounts had
to construct ten thousand clients.

The Go middleware never had this problem, because Go carries a request context
and ``ContextWithTags`` rides on it. This is that same idea for Python, using
``contextvars``, which is what asyncio propagates across ``await`` and what
``ThreadPoolExecutor`` copies into a worker::

    for account in accounts:
        with with_tags({"endUserId": account.id}):
            client.chat.completions.create(...)   # module-level client

MERGE ORDER matches Go and the TypeScript SDK exactly: the per-request tags go
on top of the ones given at the wrap site and win on a key collision.
``feature`` set once at the wrap site therefore survives, while ``endUserId``
set here overrides anything static with the same name.

NESTING merges too, inner over outer, so a handler can set ``endUserId`` and an
inner block can add ``feature`` without either erasing the other.

RESERVED KEYS ARE camelCase, here as everywhere else: ``endUserId``, not
``end_user_id``. A snake_case key is stored as an ordinary custom tag and the
Customers page stays empty, which is the quietest way to get nothing.
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Dict, Iterator, Optional

_ambient: ContextVar[Optional[Dict[str, Any]]] = ContextVar("kostlens_tags", default=None)


@contextmanager
def with_tags(tags: Dict[str, Any]) -> Iterator[None]:
    """Attaches ``tags`` to every call tracked inside the block.

    Restores the previous value on the way out, including when the block
    raises, so a failing request never leaks its customer id into the next one.
    """
    token = _ambient.set({**(_ambient.get() or {}), **tags})
    try:
        yield
    finally:
        _ambient.reset(token)


def resolve_tags(at_wrap_site: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The tags a call should carry: wrap-site ones with the ambient on top.

    Called at CALL time and never at wrap time, which is the whole point: the
    ambient value only exists inside ``with_tags``, and the wrapper is normally
    built long before any request arrives.
    """
    per_request = _ambient.get()
    if per_request is None:
        return at_wrap_site
    return {**(at_wrap_site or {}), **per_request}
