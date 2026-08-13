# @kostlens/ci

Fail your pipeline when AI spend crosses a ceiling.

```bash
npx @kostlens/ci --max-usd 5
# or, installed: kostlens-ci --max-usd 5
```

Compares your project's AI spend in the last N hours (default 24) against the
previous window, prints a small report, and exits:

- `0` - spend under the ceiling
- `1` - ceiling crossed (fails the pipeline)
- `2` - configuration or network error

## Usage

```bash
KOSTLENS_KEY=kl_live_... kostlens-ci --max-usd 5 --hours 24 --feature chat
```

| Flag | Meaning |
|---|---|
| `--max-usd <n>` | ceiling in USD for the window (required) |
| `--hours <n>` | window size, default 24 |
| `--feature <tag>` | only count spend tagged with this feature |

## GitHub Actions example

```yaml
- name: AI cost check
  run: npx @kostlens/ci --max-usd 5
  env:
    KOSTLENS_KEY: ${{ secrets.KOSTLENS_KEY }}
```

Part of [KostLens](https://kostlens.com). MIT © KostLens
