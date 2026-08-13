# @kostlens/mcp

MCP server for [KostLens](https://kostlens.com). Ask about your AI costs in
plain language, from any MCP-compatible assistant or editor:

> "Which customer costs us the most this month?"

## Tools

- `get_usage_summary` - spend, events and errors for a window
- `get_cost_breakdown` - by model, provider, feature or day
- `get_top_customers` - cost per end user

## Setup (Claude Desktop, Claude Code, or any MCP client)

```json
{
  "mcpServers": {
    "kostlens": {
      "command": "npx",
      "args": ["-y", "@kostlens/mcp"],
      "env": { "KOSTLENS_KEY": "kl_live_..." }
    }
  }
}
```

The key is a project API key from your KostLens dashboard
(app.kostlens.com → Settings → API keys).

MIT © KostLens
