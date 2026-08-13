from .client import KostLens
from .tags import with_tags
from .wrappers import wrap_anthropic, wrap_google_genai, wrap_openai

# Read from the installed distribution instead of hardcoding it here, so the
# number can never disagree with what pip actually installed. A version that
# lies is worse than no version at all, because the one moment anybody reads
# it is while reporting a bug.
try:  # pragma: no cover - the fallback is the interesting branch
    from importlib.metadata import PackageNotFoundError
    from importlib.metadata import version as _version

    __version__ = _version("kostlens")
except (ImportError, PackageNotFoundError):  # running from source, not installed
    __version__ = "0.0.0.dev0"

__all__ = [
    "KostLens",
    "with_tags",
    "wrap_openai",
    "wrap_anthropic",
    "wrap_google_genai",
    "__version__",
]
