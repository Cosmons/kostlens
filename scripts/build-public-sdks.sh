#!/usr/bin/env bash
# Assembles the tree of the PUBLIC kostlens/sdks repo out of this monorepo.
#
# The SDKs are MIT and promised as open; the platform is closed. They live in here
# because the tests and the dogfooding depend on them as workspaces, so the public repo
# is a mirror assembled at publish time, not a second source of truth. It runs at release,
# alongside the npm publish: same cadence, one thing to remember instead of two.
#
#   bash scripts/build-public-sdks.sh [destination]
#
# With no destination, it writes to ../kostlens-sdks-public.
#
# What it deliberately does NOT do: commit and push. Publishing code to the world is
# irreversible (npm and the Go proxy keep a copy forever), so the last step belongs to a
# person who looked at the diff.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${1:-${ROOT}/../kostlens-sdks-public}"

mkdir -p "${DEST}"
# Only the content we generate goes; a .git that already exists at the destination
# survives, otherwise every run would lose the public repo's history.
find "${DEST}" -mindepth 1 -maxdepth 1 ! -name ".git" -exec rm -rf {} +

copy() { # copy <source> <destination>
  mkdir -p "$(dirname "${DEST}/$2")"
  cp -r "${ROOT}/$1" "${DEST}/$2"
}

copy packages/sdk           typescript
copy packages/llm-wrapped   typescript-llm-wrapped
copy packages/ci            typescript-ci
copy packages/mcp           typescript-mcp
copy sdk-python             python
copy sdk-go                 go
# The monorepo has no LICENSE at its root (the platform is closed); the public repo's is
# the MIT one each SDK already carries.
copy packages/sdk/LICENSE   LICENSE

# Build and test artefacts do not go into the public repo: whoever reads the code does
# not want a compiled dist/, and a 200 MB .venv belongs nowhere.
find "${DEST}" -type d \( -name dist -o -name node_modules -o -name .venv \
  -o -name __pycache__ -o -name .pytest_cache -o -name "*.egg-info" \) \
  -prune -exec rm -rf {} + 2>/dev/null || true

# Generated here rather than left to survive at the destination, because the wipe above
# takes everything but .git: a file the script does not produce disappears on the next
# run. It was added by hand on 06/08/2026 after a sync left __pycache__ staged, and it
# lasted exactly until this script ran again.
cat > "${DEST}/.gitignore" <<'IGNORE'
# Build output and local environments. None of it belongs in a mirror whose whole job is
# to show the SOURCE: npm and PyPI ship the built artefacts, and Go builds from these
# files directly.
node_modules/
dist/
.venv/
__pycache__/
*.pyc
.pytest_cache/
.DS_Store
IGNORE

cat > "${DEST}/README.md" <<'MD'
# KostLens SDKs

Client libraries for [KostLens](https://kostlens.com), the financial layer
for AI usage: cost per customer, per feature and per model, across every
provider you use.

All of them are MIT licensed and follow one rule above every other: **the
SDK must never break the host application.** Tracking is best effort. If
our API is slow, unreachable or wrong, your users still get their answer.

| Language   | Package                                                 | Install                                  |
| ---------- | ------------------------------------------------------- | ---------------------------------------- |
| TypeScript | [`@kostlens/track`](https://npmjs.com/package/@kostlens/track) | `npm i @kostlens/track`            |
| Python     | [`kostlens`](https://pypi.org/project/kostlens/)        | `pip install kostlens`                   |
| Go         | this repo                                               | `go get github.com/kostlens/sdks/go`     |

Also here:

- `typescript-ci` - [`@kostlens/ci`](https://npmjs.com/package/@kostlens/ci), fails a pull request that costs more than a threshold
- `typescript-mcp` - [`@kostlens/mcp`](https://npmjs.com/package/@kostlens/mcp), reads your usage from an MCP client
- `typescript-llm-wrapped` - [`llm-wrapped`](https://npmjs.com/package/llm-wrapped), `npx llm-wrapped` prints a card of your last 30 days

Docs: <https://kostlens.com/docs/>

## About this repository

This is the published source of the SDKs, mirrored from the monorepo where
KostLens itself is built. The Go module builds and tests here as it stands.
The TypeScript packages carry a `workspace:*` dev dependency from that
monorepo, so they are compiled there rather than from a clone of this repo;
what ships to npm is a self-contained bundle with no runtime dependencies
at all.

Issues and pull requests are welcome. A merged change is copied back by
hand rather than merged directly, and we will say so on the pull request.
MD

# ---------------------------------------------------------------------------
# Sweep before publishing.
#
# This part exists because the first review I did was a grep for half a dozen words and
# it walked straight past three real leaks: the name of another of the owner's projects
# in a comment, two references to the internal planning document, and Portuguese comments
# in the middle of code written entirely in English. None was a technical secret; all of
# them gave away things that are nobody else's business. A check that depends on someone
# remembering to check is not a check.
# ---------------------------------------------------------------------------
fail=0
flag() { # flag <label> <extended regex>
  local hits
  hits="$(grep -rniE "$2" "${DEST}" \
    --include=*.ts --include=*.py --include=*.go --include=*.md \
    --include=*.toml --include=*.json --include=*.mod 2>/dev/null || true)"
  if [ -n "${hits}" ]; then
    echo "LEAK - $1:" >&2
    echo "${hits}" | sed "s|${DEST}/||" >&2
    fail=1
  fi
}

flag "infra/server"          '80\.190\.[0-9]+|contabo|vmi[0-9]{6}|/etc/kostlens|/opt/kostlens'
flag "credential"            'BETTER_AUTH_SECRET|MASTER_KEY|DATABASE_URL|postgres://|-----BEGIN'
# `AQ.` is Google's NEWER credential prefix and was missing until 06/08/2026,
# when a real one of that shape went past this sweep unnoticed. It was found by
# accident, grepping for something else. AIza alone covers the old API keys and
# nothing else, which is the failure mode this whole block was written about: a
# check that only looks for the shapes somebody happened to think of.
flag "real key"              'sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{40,}|AIza[A-Za-z0-9_-]{30,}|AQ\.[A-Za-z0-9_-]{30,}'
# The private list used to be written out here, which meant this checker
# published the very names it existed to protect. It comes from the environment
# now: PRIVATE_NAMES='name1|name2|name3' before running.
flag "project/client name"   "${PRIVATE_NAMES:-krayli}"
flag "internal document"     'PLANO\.md|AUDITORIA|MEMORY\.md|CLAUDE\.md'
flag "monorepo path"         'packages/(shared|db|auth|connectors)|apps/(api|web|ingest|jobs)'
flag "internal architecture" 'model_prices|usage_daily|org_plans|drizzle|better-auth|pglite'
# Words that only exist in Portuguese. The public code is entirely in English; a stray
# line in another language reads as a leaked draft.
flag "portuguese"            '\b(nao|não|entao|então|porque|precisa|usuario|arquivo|senha|catalogo|cartao|tambem|proprio|apenas|voce)\b'

if [ "${fail}" -ne 0 ]; then
  echo >&2
  echo "DO NOT PUBLISH. Fix it in the monorepo and run this script again." >&2
  exit 1
fi

echo "sweep clean: no leaks across $(find "${DEST}" -type f | wc -l) files"
echo "public repo assembled at ${DEST}"
echo
echo "review it and only then publish:"
echo "  cd ${DEST} && git status && git diff"
