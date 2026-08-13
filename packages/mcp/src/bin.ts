#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { costBreakdown, topCustomers, usageSummary, type McpConfig } from "./tools.js";

const key = process.env.KOSTLENS_KEY;
if (!key) {
  console.error("kostlens-mcp: set KOSTLENS_KEY to your ingest key (kl_live_...)");
  process.exit(2);
}
const config: McpConfig = {
  url: process.env.KOSTLENS_INGEST_URL ?? "https://ingest.kostlens.com",
  key,
};

const server = new McpServer({ name: "kostlens", version: "0.1.0" });

server.registerTool(
  "get_usage_summary",
  {
    description:
      "AI spend for the last N hours (cost in USD + event count), with the previous window as baseline. Use this for 'how much did we spend today?'",
    inputSchema: {
      hours: z.number().int().min(1).max(720).optional().describe("Window size in hours (default 24)"),
    },
  },
  (args) => usageSummary(config, args),
);

server.registerTool(
  "get_cost_breakdown",
  {
    description:
      "AI cost broken down by model, provider, feature or day. Use this for 'which model costs the most?' or 'what does the chat feature cost?'",
    inputSchema: {
      by: z.enum(["model", "provider", "feature", "day"]).optional().describe("Dimension (default model)"),
      from: z.string().optional().describe("Start day, YYYY-MM-DD"),
      to: z.string().optional().describe("End day, YYYY-MM-DD"),
    },
  },
  (args) => costBreakdown(config, args),
);

server.registerTool(
  "get_top_customers",
  {
    description:
      "Cost per end customer (from SDK endUserId tags), most expensive first. Use this for 'which customer costs us the most?'",
    inputSchema: {
      from: z.string().optional().describe("Start day, YYYY-MM-DD"),
      to: z.string().optional().describe("End day, YYYY-MM-DD"),
      limit: z.number().int().min(1).max(100).optional().describe("Max customers (default 20)"),
    },
  },
  (args) => topCustomers(config, args),
);

const transport = new StdioServerTransport();
await server.connect(transport);
