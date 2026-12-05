#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  fal,
  saveAllOutputs,
  uploadFile,
  extractApiError,
  searchModels,
} from "./core";
import {
  assertPathAllowed,
  clientRootsEnabled,
  enablePathRestrictions,
  getAllowedRoots,
  setClientRoots,
} from "./paths";
import {
  SpendTracker,
  crossesLine,
  getLedgerPath,
  usd,
  type Estimate,
} from "./spend";

console.error("[fal] Loading MCP server module...");

// ── Tool definitions (primitives only) ──

const TOOLS = [
  {
    name: "fal_submit",
    description:
      "Submit an async job to any fal.ai model. Costs are estimated before submitting; if the reply says SPEND CHECK-IN REQUIRED, ask the user before resending. IMPORTANT: Do NOT guess model IDs — they are not intuitive (e.g. Seedance 2.0 is \"bytedance/seedance-2.0/image-to-video\", not \"fal-ai/seedance-2.0\"). If you are not 100% certain of the exact endpoint ID, call fal_search_models first to find it. Input must be a JSON string matching the target model's API schema. Returns a request_id for tracking with fal_status and fal_result. Recommended for video generation and any job taking >30 seconds.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model_id: {
          type: "string",
          description: "Full model ID (use fal_search_models to find it)",
        },
        input: {
          type: "string",
          description: "JSON string of model input parameters",
        },
        wait: {
          type: "boolean",
          description:
            "Wait for completion and return result (default: false). For video, prefer false and poll with fal_status.",
        },
        output: {
          type: "string",
          description:
            "Absolute path for the output file (only with wait: true). If there are several outputs, the rest are saved beside it as name-2, name-3 and so on. Must be inside an allowed folder. Omit to auto-name files in the output folder.",
        },
        spend_confirmation: {
          type: "string",
          description:
            "One-time code from a spend check-in. Only set this after the user has agreed to the check-in question for this exact request. Never set it on your own initiative.",
        },
      },
      required: ["model_id", "input"],
    },
  },
  {
    name: "fal_run",
    description:
      "Run any fal.ai model synchronously. Best for fast operations like image generation or upscaling. For video generation, prefer fal_submit (async) to avoid timeouts. Costs are estimated before running; if the reply says SPEND CHECK-IN REQUIRED, ask the user before resending. IMPORTANT: Do NOT guess model IDs. If unsure of the exact endpoint ID, call fal_search_models first — model IDs are vendor-specific paths, not simple names.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model_id: {
          type: "string",
          description: "Full model ID (use fal_search_models to find it)",
        },
        input: {
          type: "string",
          description: "JSON string of model input parameters",
        },
        output: {
          type: "string",
          description:
            "Absolute path for the output file. If there are several outputs, the rest are saved beside it as name-2, name-3 and so on. Must be inside an allowed folder. Omit to auto-name files in the output folder.",
        },
        spend_confirmation: {
          type: "string",
          description:
            "One-time code from a spend check-in. Only set this after the user has agreed to the check-in question for this exact request. Never set it on your own initiative.",
        },
      },
      required: ["model_id", "input"],
    },
  },
  {
    name: "fal_status",
    description:
      "Check the status of a queued fal.ai job. Returns IN_QUEUE, IN_PROGRESS, or COMPLETED with timing info.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model_id: {
          type: "string",
          description: "Full model ID (use fal_search_models to find it)",
        },
        request_id: {
          type: "string",
          description: "Request ID from fal_submit",
        },
        logs: { type: "boolean", description: "Include processing logs" },
      },
      required: ["model_id", "request_id"],
    },
  },
  {
    name: "fal_result",
    description:
      "Get the result of a completed fal.ai job. Returns the output (video URL, image URLs, etc.). If inference_time is suspiciously short (<5 seconds for video), the job likely failed — check the response for error details.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model_id: {
          type: "string",
          description: "Full model ID (use fal_search_models to find it)",
        },
        request_id: {
          type: "string",
          description: "Request ID from fal_submit",
        },
        output: {
          type: "string",
          description:
            "Absolute path for the output file. If there are several outputs, the rest are saved beside it as name-2, name-3 and so on. Must be inside an allowed folder. Omit to auto-name files in the output folder.",
        },
      },
      required: ["model_id", "request_id"],
    },
  },
  {
    name: "fal_cancel",
    description: "Cancel a queued fal.ai job.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model_id: {
          type: "string",
          description: "Full model ID (use fal_search_models to find it)",
        },
        request_id: {
          type: "string",
          description: "Request ID to cancel",
        },
      },
      required: ["model_id", "request_id"],
    },
  },
  {
    name: "fal_upload",
    description:
      "Upload a local file to fal.ai CDN and get a URL back. Use this to prepare images/videos as inputs for other tools. Only files inside the allowed folders can be uploaded.",
    inputSchema: {
      type: "object" as const,
      properties: {
        file_path: {
          type: "string",
          description:
            "Absolute local file path to upload. Must be inside an allowed folder (FAL_ALLOWED_DIRS or FAL_OUTPUT_DIR).",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "fal_search_models",
    description:
      "ALWAYS call this tool FIRST when the user requests a model you don't have the exact endpoint ID for. Searches fal.ai's full live catalog of 1300+ models in real-time. Returns the exact endpoint_id to pass to fal_run or fal_submit. Model IDs on fal.ai are NOT guessable — they follow vendor-specific paths (e.g. \"bytedance/seedance-2.0/image-to-video\", \"fal-ai/kling-video/v3.0/pro/image-to-video\"). Guessing will either hit the wrong model or fail silently. New models appear here immediately when published — no code update needed.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description:
            "Search query (e.g. \"seedance\", \"flux\", \"kling\"). Omit to list all models.",
        },
        category: {
          type: "string",
          description:
            "Filter by category: text-to-image, image-to-image, text-to-video, image-to-video, video-to-video, text-to-audio, speech-to-text, llm, vision, training",
        },
        limit: {
          type: "number",
          description: "Max results to return (default: 20)",
        },
        cursor: {
          type: "string",
          description: "Pagination cursor from previous search to get next page",
        },
      },
    },
  },
  {
    name: "fal_estimate_cost",
    description:
      "Estimate what a request would cost without running it. Free; nothing is submitted. Returns the estimate, this month's estimated spend so far, and whether running it would trigger a spend check-in.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model_id: {
          type: "string",
          description: "Full model ID (use fal_search_models to find it)",
        },
        input: {
          type: "string",
          description: "JSON string of the model input parameters you would send",
        },
      },
      required: ["model_id", "input"],
    },
  },
  {
    name: "fal_spend_summary",
    description:
      "Show this month's estimated fal spend, the next check-in amount, and totals for previous months. Also refreshes the Markdown spend report, if one is configured, and says whether that worked. Free; nothing is sent to fal.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
  },
];

// ── Spend tracking ──

const spend = new SpendTracker();

async function costLine(estimate: Estimate): Promise<string> {
  const total = await spend.currentMonthTotal();
  const cost =
    estimate.usd === null ? "unknown" : `${usd(estimate.usd)} (${estimate.confidence})`;
  return `Estimated cost: ${cost}. Estimated spend this month: ${usd(total)}.`;
}

// ── Output delivery ──

// A model has already run (and been billed) by the time we save its output, so
// a failed save must never hide the result.
async function deliver(
  data: any,
  model: string,
  output?: string
): Promise<string> {
  const json = JSON.stringify(data, null, 2);
  try {
    const saved = await saveAllOutputs(data, model, output);
    if (saved.length === 1) {
      return `Saved to ${saved[0].path} (${saved[0].size})\n${json}`;
    }
    if (saved.length > 1) {
      const list = saved.map((f) => `  ${f.path} (${f.size})`).join("\n");
      return `Saved ${saved.length} files:\n${list}\n${json}`;
    }
  } catch (err: any) {
    return `Generation succeeded but saving failed: ${err?.message || String(err)}\nThe output URLs below are still valid.\n${json}`;
  }
  return json;
}

// Reject a disallowed save path before any paid work starts.
async function checkOutputArg(output?: string): Promise<string | null> {
  if (!output) return null;
  try {
    await assertPathAllowed(output, "write");
    return null;
  } catch (err: any) {
    return `Error: ${err?.message || String(err)}\nNothing was submitted.`;
  }
}

// ── Tool handlers ──

async function handleTool(
  name: string,
  args: Record<string, any>
): Promise<string> {
  switch (name) {
    case "fal_run": {
      const model = args.model_id;
      let input: Record<string, any>;
      try {
        input = JSON.parse(args.input);
      } catch {
        return "Error: Invalid JSON in input parameter. Ensure the input is a valid JSON string.";
      }
      const blocked = await checkOutputArg(args.output);
      if (blocked) return blocked;
      const gate = await spend.preflight("run", model, input, args.spend_confirmation);
      if (!gate.ok) return gate.message;
      try {
        const result = await fal.run(model, { input });
        await spend.record("run", model, gate.estimate, (result as any)?.requestId);
        const delivered = await deliver(result.data, model, args.output);
        return `${await costLine(gate.estimate)}\n${delivered}`;
      } catch (err: any) {
        return await extractApiError(err);
      }
    }

    case "fal_submit": {
      const model = args.model_id;
      let input: Record<string, any>;
      try {
        input = JSON.parse(args.input);
      } catch {
        return "Error: Invalid JSON in input parameter. Ensure the input is a valid JSON string.";
      }
      if (args.wait) {
        const blocked = await checkOutputArg(args.output);
        if (blocked) return blocked;
        const gate = await spend.preflight("run", model, input, args.spend_confirmation);
        if (!gate.ok) return gate.message;
        try {
          const result = await fal.subscribe(model, { input });
          await spend.record("run", model, gate.estimate, (result as any)?.requestId);
          const delivered = await deliver(result.data, model, args.output);
          return `${await costLine(gate.estimate)}\n${delivered}`;
        } catch (err: any) {
          return await extractApiError(err);
        }
      }
      const gate = await spend.preflight("submit", model, input, args.spend_confirmation);
      if (!gate.ok) return gate.message;
      try {
        const submitted = await fal.queue.submit(model, { input });
        // An async job is recorded when it is accepted; cancelling it reverses the entry.
        await spend.record("submit", model, gate.estimate, (submitted as any)?.request_id);
        return `${await costLine(gate.estimate)}\n${JSON.stringify(submitted, null, 2)}`;
      } catch (err: any) {
        return await extractApiError(err);
      }
    }

    case "fal_status": {
      const model = args.model_id;
      try {
        const result = await fal.queue.status(model, {
          requestId: args.request_id,
          logs: args.logs ? true : undefined,
        });
        return JSON.stringify(result, null, 2);
      } catch (err: any) {
        return await extractApiError(err);
      }
    }

    case "fal_result": {
      const model = args.model_id;
      try {
        const result = await fal.queue.result(model, {
          requestId: args.request_id,
        });
        return await deliver(result.data, model, args.output);
      } catch (err: any) {
        return await extractApiError(err);
      }
    }

    case "fal_cancel": {
      try {
        await fal.queue.cancel(args.model_id, {
          requestId: args.request_id,
        });
        const reversed = await spend.voidRequest(args.request_id);
        return reversed ? "Cancelled. Its cost was removed from the spend ledger." : "Cancelled.";
      } catch (err: any) {
        return await extractApiError(err);
      }
    }

    case "fal_upload": {
      try {
        return await uploadFile(args.file_path);
      } catch (err: any) {
        return `Upload error: ${err.message}`;
      }
    }

    case "fal_search_models": {
      try {
        const result = await searchModels({
          query: args.query,
          category: args.category,
          limit: args.limit || 20,
          cursor: args.cursor,
        });

        if (result.models.length === 0) {
          return "No models found." + (args.query ? ` Try a different search term.` : "");
        }

        const lines = result.models.map(
          (m) =>
            `${m.endpoint_id.padEnd(45)} ${m.category.padEnd(18)} ${m.display_name}`
        );
        let output = `${"MODEL ID".padEnd(45)} ${"CATEGORY".padEnd(18)} DISPLAY NAME\n${"-".repeat(100)}\n${lines.join("\n")}`;

        if (result.has_more && result.next_cursor) {
          output += `\n\n[More results available — pass cursor: "${result.next_cursor}" to get next page]`;
        }

        return output;
      } catch (err: any) {
        return `Model search error: ${err.message}`;
      }
    }

    case "fal_estimate_cost": {
      let input: Record<string, any>;
      try {
        input = JSON.parse(args.input);
      } catch {
        return "Error: Invalid JSON in input parameter. Ensure the input is a valid JSON string.";
      }
      const estimate = await spend.estimate(args.model_id, input);
      const total = await spend.currentMonthTotal();
      const lines = [
        estimate.usd === null
          ? `Estimated cost: unknown (${estimate.basis})`
          : `Estimated cost: ${usd(estimate.usd)} (${estimate.confidence}; ${estimate.basis})`,
        `Estimated spend this month so far: ${usd(total)}`,
      ];
      if (estimate.usd !== null) {
        lines.push(`After this request: ${usd(total + estimate.usd)}`);
      }
      const step = spend.step;
      if (step > 0) {
        const asks = estimate.usd === null || crossesLine(total, estimate.usd, step);
        lines.push(
          asks
            ? "Running it would trigger a spend check-in with the user."
            : "Running it would not trigger a spend check-in."
        );
      }
      return lines.join("\n");
    }

    case "fal_spend_summary": {
      return await spend.summary();
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ── Server setup ──

function createServer(): Server {
  const server = new Server(
    { name: "fal", version: "3.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (clientRootsEnabled()) await (rootsLoad ?? loadClientRoots(server));
    try {
      const text = await handleTool(name, args || {});
      return { content: [{ type: "text", text }] };
    } catch (err: any) {
      const errText = await extractApiError(err);
      return {
        content: [{ type: "text", text: errText }],
        isError: true,
      };
    }
  });

  return server;
}

// ── Client roots ──

// Ask the client which folders it is working in and allow those for this
// session. Opt-in (FAL_ALLOW_CLIENT_ROOTS), and only for clients that support it.
async function refreshClientRoots(server: Server): Promise<void> {
  if (!clientRootsEnabled()) return;
  if (!server.getClientCapabilities()?.roots) {
    console.error("[fal] Client does not report workspace roots; none added.");
    return;
  }
  try {
    const { roots } = await server.listRoots();
    const { accepted, rejected } = setClientRoots(roots.map((r) => r.uri));
    console.error("[fal] Client roots allowed:", accepted.join(", ") || "(none)");
    if (rejected.length) {
      console.error("[fal] Client roots ignored (not a local folder, or too broad):", rejected.join(", "));
    }
  } catch (err: any) {
    console.error("[fal] Could not read client roots:", err?.message || err);
  }
}

// The most recent roots lookup. Tool calls wait for it, so a request that
// arrives straight after connecting is not refused for a folder still loading.
let rootsLoad: Promise<void> | null = null;

function loadClientRoots(server: Server): Promise<void> {
  rootsLoad = refreshClientRoots(server);
  return rootsLoad;
}

function watchClientRoots(server: Server): void {
  if (!clientRootsEnabled()) return;
  server.oninitialized = () => {
    void loadClientRoots(server);
  };
  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    await loadClientRoots(server);
  });
}

// ── Transport setup ──

async function main() {
  console.error("[fal] main() started");
  console.error("[fal] FAL_KEY set:", !!process.env.FAL_KEY);
  console.error("[fal] Node version:", process.version);

  // The server is driven by a model: confine local file access to known folders.
  enablePathRestrictions();
  console.error("[fal] Local file access limited to:", getAllowedRoots().join(", "));
  console.error("[fal] Spend ledger:", getLedgerPath());
  console.error(
    "[fal] Spend check-in every:",
    spend.step > 0 ? usd(spend.step) : "off"
  );

  const server = createServer();
  watchClientRoots(server);
  console.error("[fal] Client workspace roots:", clientRootsEnabled() ? "allowed" : "not used");
  console.error("[fal] Server created, connecting stdio transport...");
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[fal] Connected and ready");
}

main().catch((err) => {
  console.error("[fal] Fatal error:", err?.stack || err);
  process.exit(1);
});
