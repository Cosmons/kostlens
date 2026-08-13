# llm-wrapped

Your AI spend, **wrapped**. A Spotify-Wrapped-style card for your OpenAI or
Anthropic bill, right in the terminal.

```bash
npx llm-wrapped
```

Paste a provider **admin key** (read-only usage scope is enough) and get:

- last 30 days of spend and a projection for the month
- a daily sparkline and your most expensive day
- your top models by cost

Nothing is stored, nothing leaves your machine except the calls to your own
provider's usage API. The key is read from a prompt (or `OPENAI_ADMIN_KEY` /
`ANTHROPIC_ADMIN_KEY`) and used only for those calls.

Want this per customer and per feature, continuously, with alerts?
That's [KostLens](https://kostlens.com).

MIT © KostLens
