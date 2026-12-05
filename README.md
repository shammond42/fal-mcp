# Fal.ai CLI & MCP Server

[![npm version](https://img.shields.io/npm/v/@sebgrosjean/fal.svg)](https://www.npmjs.com/package/@sebgrosjean/fal)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-green.svg)](https://nodejs.org/)

Run any fal.ai model from the terminal or through an MCP server. Dynamic model discovery across 1300+ models and companion skills for Kling 3.0, Nano Banana 2, and Seedance 2.0.

## Features

- **Dynamic model discovery** — search fal.ai's full catalog in real-time, no code updates needed when new models launch
- **CLI with shortcuts** — `generate`, `edit`, `video`, `upscale` commands with friendly flags
- **Generic commands** — `run`, `submit`, `status`, `result`, `cancel` work with any model using raw JSON
- **MCP server** — 9 tools for Claude Desktop, Claude Code, Claude CoWork, Cursor, and other MCP clients
- **MCPB package** — one-click install for Claude CoWork users
- **Companion skills** — detailed prompting guides for Kling 3.0, Seedance 2.0, and Nano Banana 2
- **Auto-save** — outputs auto-download to your Downloads folder (or `FAL_OUTPUT_DIR`)
- **Local file upload** — local images/videos/audio are auto-uploaded to fal CDN

## Requirements

- Node.js >= 18
- A fal.ai API key ([get one here](https://fal.ai/dashboard/keys))

## Installation

### npm (CLI + MCP Server)

```bash
# Zero-install (recommended)
npx @sebgrosjean/fal models seedance

# Global install
npm install -g @sebgrosjean/fal
```

### Claude CoWork (MCPB)

Download `fal.mcpb` from the [latest release](https://github.com/ZenCocoon/fal/releases) and install it in Claude CoWork. The MCPB bundles the MCP server, companion skills, and documentation in a single file — no npm or Node.js setup required on the user's machine.

### Claude Code

```bash
claude mcp add fal -- npx -y @sebgrosjean/fal@latest
```

### Claude Desktop / Cursor

Add to your MCP config (`~/.claude/claude_desktop_config.json` or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "fal": {
      "command": "npx",
      "args": ["-y", "@sebgrosjean/fal@latest"],
      "env": {
        "FAL_KEY": "your-fal-api-key"
      }
    }
  }
}
```

### From Source

```bash
git clone https://github.com/ZenCocoon/fal.git
cd fal && npm ci && npm run build
```

`npm ci` installs exactly the versions recorded in `package-lock.json`. Dependency versions are pinned in `package.json` as well, so a rebuild later gets the same code.

Set your API key:

```bash
export FAL_KEY="your-fal-api-key"
```

#### Running a local build from an MCP client

MCP clients start the server themselves and do not read your shell profile, so `export` lines in `.zshrc` are not seen. Keep the key and settings in one private file and load it with Node's `--env-file` flag (Node 20.6 or later). Every client can then share the same file:

```bash
# ~/.config/fal-mcp/.env   (chmod 600)
FAL_KEY=your-fal-api-key
FAL_OUTPUT_DIR=/Users/you/Pictures/fal
FAL_ALLOWED_DIRS=/Users/you/Pictures/fal:/Users/you/Documents/references
```

```json
"fal": {
  "command": "/absolute/path/to/node",
  "args": [
    "--env-file=/Users/you/.config/fal-mcp/.env",
    "/absolute/path/to/fal/dist/mcp.js"
  ]
}
```

Use full paths throughout: clients do not have your shell's `PATH`, and neither JSON nor the env file expands `~`. With a version manager, point `command` at the real binary (for example the output of `asdf which node`), not a shim. On macOS, Claude Desktop's config file is `~/Library/Application Support/Claude/claude_desktop_config.json`.

## Quick Start

```bash
# Search for models (always start here to find the exact endpoint ID)
fal models seedance
fal models --category text-to-video
fal models chatgpt

# Generate an image
fal generate -p "A sunset over the ocean" -o sunset.png

# Run any model directly
fal run openai/gpt-image-2 -i '{"prompt": "A cat astronaut", "image_size": "square_hd"}'

# Generate a video
fal video --start photo.png -p "slow zoom in, golden hour light" -m bytedance/seedance-2.0/image-to-video

# Upscale an image
fal upscale --image photo.jpg --scale 4 -o photo-4x.png
```

## MCP Tools

| Tool | Description |
|------|-------------|
| `fal_search_models` | Search fal.ai's full model catalog in real-time |
| `fal_run` | Run any model synchronously (image gen, upscaling) |
| `fal_submit` | Submit async job (video gen, anything >30s) |
| `fal_status` | Check job status (IN_QUEUE, IN_PROGRESS, COMPLETED) |
| `fal_result` | Get completed job output |
| `fal_cancel` | Cancel a queued job |
| `fal_upload` | Upload local file to fal CDN |
| `fal_estimate_cost` | Estimate what a request would cost, without running it |
| `fal_spend_summary` | Show this month's estimated spend and past monthly totals |

## CLI Commands

### Shortcut Commands

#### `generate` — Text-to-Image

```bash
fal generate -p "A sunset over the ocean" -o sunset.png
fal generate -p "..." -m fal-ai/flux-2-flex --size landscape_16_9
fal generate -p "..." -m fal-ai/nano-banana-2 --ratio 16:9 --resolution 2K
```

#### `edit` — Image Editing

```bash
fal edit -p "Add string lights" --images photo.png -o result.png
```

#### `video` — Video Generation

```bash
fal video --start frame.png -p "smooth zoom in" -m bytedance/seedance-2.0/image-to-video
fal video --start img.png -p "..." -m fal-ai/kling-video/v3/pro/image-to-video --duration 10 --no-audio
```

#### `upscale` — Image Upscaling

```bash
fal upscale --image photo.jpg --scale 4 -o photo-4x.png
```

### Generic Commands

```bash
# Run any model synchronously
fal run fal-ai/flux-lora -i '{"prompt": "a cat", "loras": [...]}'

# Submit async and poll
fal submit bytedance/seedance-2.0/text-to-video -i '{"prompt": "..."}'
fal status bytedance/seedance-2.0/text-to-video REQUEST_ID
fal result bytedance/seedance-2.0/text-to-video REQUEST_ID

# Upload a file
fal upload photo.png

# Search models
fal models seedance
fal models --category text-to-video --limit 10
```

### Model Discovery

Model IDs on fal.ai are vendor-specific paths that can't be guessed (e.g. `bytedance/seedance-2.0/image-to-video`, not `seedance-2.0`). Always use `fal models <query>` to find the exact endpoint ID before running a model.

```bash
fal models seedance              # Search by name
fal models --category text-to-video  # Browse by category
fal models chatgpt --limit 5    # Limit results
```

## Companion Skills

Detailed prompting guides and parameter references are included for:

- **Kling 3.0** (`skills/kling-3.0/SKILL.md`) — multi-prompt, elements, voice, audio prompting
- **Seedance 2.0** (`skills/seedance-2.0/SKILL.md`) — 6-layer prompt architecture, multi-shot brackets, multimodal references (inspired by [timkoda/seedance-skill](https://github.com/timkoda/seedance-skill))
- **Nano Banana 2** (`skills/nano-banana-2/SKILL.md`) — text-to-image, image-to-image, editing

These are automatically loaded by Claude when the MCP server is active.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `FAL_KEY` | fal.ai API key (also accepts `FAL_AI_API_KEY`) | required |
| `FAL_OUTPUT_DIR` | Directory for auto-saved outputs | `~/Downloads` |
| `FAL_ALLOWED_DIRS` | Extra folders the MCP server may read from and write to | none |
| `FAL_ALLOW_CLIENT_ROOTS` | Set to `1` to also allow the folders the MCP client reports as its workspace | off |
| `FAL_SPEND_CHECKIN_USD` | Pause for a check-in each time the month's estimated spend reaches a multiple of this amount (`0` turns check-ins off) | `5` |
| `FAL_SPEND_LEDGER` | File where the MCP server records estimated spend | `~/.config/fal-mcp/spend-ledger.jsonl` |
| `FAL_SPEND_REPORT` | Absolute path of a Markdown file to rewrite with a spend report after each paid call | not written |

## Local File Access (MCP Server)

The MCP server is driven by a model, so it only reads and writes local files inside folders you allow:

- every folder listed in `FAL_ALLOWED_DIRS` (absolute paths; separate several with `:` on macOS/Linux or `;` on Windows)
- the auto-save folder (`FAL_OUTPUT_DIR`, or `~/Downloads` when unset)
- the client's workspace folders, if you turn on `FAL_ALLOW_CLIENT_ROOTS` (see below)

Anything else is refused: `fal_upload` will not read the file, and a save path outside these folders is rejected before the model runs, so nothing is billed. When a request produces several files, all of them are saved: beside the path you gave as `name-2`, `name-3` and so on, or auto-named in the output folder. Paths must be absolute, and symlinks are resolved before checking, so a link inside an allowed folder cannot be used to reach outside it.

```json
"env": {
  "FAL_KEY": "your-fal-api-key",
  "FAL_OUTPUT_DIR": "/Users/you/Pictures/fal",
  "FAL_ALLOWED_DIRS": "/Users/you/Pictures/fal:/Users/you/Documents/references"
}
```

### Client workspace roots

Some MCP clients tell a server which folders they are working in ("roots"). A coding agent opened in a project typically reports that project's folder. Set `FAL_ALLOW_CLIENT_ROOTS=1` and the server allows those folders for the session, so a project can save outputs into itself and use its own files as references without being listed in `FAL_ALLOWED_DIRS`.

This is off by default because it trusts whatever the client reports. Two safeguards apply even when it is on: only local folders are accepted, and the filesystem root and your home folder itself are ignored as too broad. If the client changes its roots, the server follows. A client that does not report roots gets nothing extra.

The CLI is not restricted; it runs with the permissions of whoever types the command.

## Spend Tracking and Check-ins (MCP Server)

The MCP server estimates the cost of every paid call before it runs, using fal's pricing API, and keeps a ledger of what has been spent.

**Check-ins.** There is no hard cap. Instead, whenever a request would take the month's estimated total to or past the next multiple of `FAL_SPEND_CHECKIN_USD` ($5 by default), the server holds the request and returns a question for the user:

> After this $9.00 generation you will have spent $26.32 this month. Do you want to proceed?

Nothing is submitted or charged at that point. The reply includes a one-time code; the assistant asks the user, and if they agree it resends the same request with `spend_confirmation` set to that code. A code works once, only for the request it was issued for, and expires after 15 minutes. A request whose cost cannot be estimated always asks first.

**Ledger.** Each paid call is appended to `FAL_SPEND_LEDGER` as one JSON line. Synchronous calls are recorded when they succeed. Async jobs are recorded when fal accepts them, and reversed if they are cancelled with `fal_cancel`. Totals reset at the start of each calendar month (local time); earlier months are kept.

**Report.** Set `FAL_SPEND_REPORT` to the absolute path of a Markdown file and the server rewrites it after each paid call, and whenever `fal_spend_summary` is called, with the current month's detail and a table of monthly totals. Like the ledger, this path is yours to choose and is not limited by the folder allow-list; naming it does not give the assistant access to anything else in that folder. The folder must already exist; the server will not create it, so a mistyped path shows up as an error and not as a stray directory. If the report cannot be written, `fal_spend_summary` says so and gives the reason. Times in the report are local.

**Limits.** Amounts are estimates from list prices, not invoices: image models are close to exact, video is approximate. fal's pricing API reports only a model's base unit price, so per-reference-image fees are added from a short built-in list of endpoints that have been checked (currently Seedream 5.5 edit, at $0.012 per reference image per output). An endpoint with a fee that is not on that list will be under-estimated. Only calls made through this MCP server are counted; the CLI and anything run elsewhere on the same fal account are not.

## Development

```bash
npm install
npm test        # builds, then runs the tests in test/
```

## License

[MIT](LICENSE)
