# Lynkr Documentation

Welcome to the comprehensive documentation for Lynkr, the self-hosted Claude Code proxy with multi-provider support.

---

## Getting Started

New to Lynkr? Start here:

- **[Installation Guide](installation.md)** - Complete installation instructions for all methods (npm, git clone, homebrew, Docker)
- **[Provider Configuration](providers.md)** - Detailed setup for all 14+ supported providers (Databricks, Bedrock, OpenRouter, Eden AI, Ollama, llama.cpp, Azure OpenAI, Azure Anthropic, OpenAI, Atlas Cloud, LM Studio, Moonshot AI, Z.AI, Vertex AI)
- **[Quick Start Examples](installation.md#quick-start-examples)** - Copy-paste configurations to get running fast

---

## IDE & CLI Integration

Connect Lynkr to your development tools:

- **[Claude Code CLI Setup](claude-code-cli.md)** - Configure Claude Code CLI to use Lynkr
- **[Claude Desktop Setup](claude-desktop.md)** - Route the Claude Desktop app through Lynkr (macOS gateway profile, model picker as tier selector)
- **[Tier Pinning](tier-pinning.md)** - Use any desktop client's model picker as a routing tier selector (the generalized technique behind the Claude Desktop and Codex integrations)
- **[Switching Models](model-switching.md)** - Pick a tier from any client with the `lynkr-*` model ids, see which model served each request (status line, badge, headers, dashboard), and give each CLI its own model
- **[opencode Integration](opencode.md)** - Per-tier context windows via `lynkr run opencode` (picker doubles as tier pin; compaction always matches the serving model)
- **[OpenMausBot Integration](openmausbot.md)** - Run OpenMausBot bots through Lynkr's OpenAI-compatible endpoint (engine config, client profile, no tool injection)
- **[Context Window Header](context-window-header.md)** - `X-Lynkr-Context-Window`: the served model's real context window on every response, so clients can compact against the model actually serving them
- **[Codex CLI Setup](codex-cli.md)** - Configure OpenAI Codex CLI with Lynkr (config.toml, wire_api, troubleshooting)
- **[OpenClaw Integration](openclaw-integration.md)** - Use OpenClaw with Lynkr as its AI backend
- **[Cursor IDE Integration](cursor-integration.md)** - Full Cursor IDE setup with troubleshooting
- **[Embeddings Configuration](embeddings.md)** - Enable @Codebase semantic search with 4 provider options (Ollama, llama.cpp, OpenRouter, OpenAI)

---

## Core Features

Understand Lynkr's capabilities:

- **[Architecture & Features](features.md)** - System architecture, request flow, format conversion, and core capabilities
- **[Routing & Model Tiering](routing.md)** - 4-tier model system, 5-phase complexity scoring (including Graphify structural analysis), agentic workflow detection, routing telemetry, and cost optimization
- **[Menu-Bar Icon](menu-bar.md)** - `lynkr tray`: the served model and routing tier in the macOS menu bar or GNOME panel, with shortcuts to the dashboard and `.env`
- **[Memory System](memory-system.md)** - Titans-inspired long-term memory with surprise-based filtering and decay
- **[Token Optimization](token-optimization.md)** - Achieve 60-80% cost reduction through 7 optimization phases including Distill-powered structural dedup, delta rendering, and smart compression
- **[Headroom Compression](headroom.md)** - 47-92% token reduction through intelligent context compression (Smart Crusher, CCR, LLMLingua) with auto-rebuild on start
- **[Tool Calling](tools.md)** - Client-side tool execution, MCP support

---

## Deployment & Operations

Production deployment guides:

- **[Docker Deployment](docker.md)** - docker-compose setup with GPU support, volume management, and multi-service orchestration
- **[Production Hardening](production.md)** - Circuit breakers, load shedding, Prometheus metrics, health checks, and observability
- **[API Reference](api.md)** - Complete endpoint documentation, request/response formats, OpenAI compatibility layer

---

## Support & Development

Get help and contribute:

- **[Troubleshooting Guide](troubleshooting.md)** - Common issues and solutions for all providers
- **[FAQ](faq.md)** - Frequently asked questions about features, providers, and deployment
- **[Testing Guide](testing.md)** - Running tests, writing new tests, CI/CD integration
- **[Contributing Guide](contributing.md)** - How to contribute, code style, pull request process

---

## External Resources

- **[DeepWiki Documentation](https://deepwiki.com/Fast-Editor/Lynkr)** - AI-powered documentation search and Q&A
- **[GitHub Repository](https://github.com/Fast-Editor/Lynkr)** - Source code and issue tracker
- **[NPM Package](https://www.npmjs.com/package/lynkr)** - Official npm package
- **[GitHub Discussions](https://github.com/Fast-Editor/Lynkr/discussions)** - Community Q&A and feature discussions

---

## Quick Navigation by Topic

### Setup & Configuration
- [Installation](installation.md) | [Providers](providers.md) | [Claude Code](claude-code-cli.md) | [Claude Desktop](claude-desktop.md) | [Codex CLI](codex-cli.md) | [OpenClaw](openclaw-integration.md) | [Cursor](cursor-integration.md) | [OpenMausBot](openmausbot.md) | [Embeddings](embeddings.md)

### Features & Optimization
- [Features](features.md) | [Routing](routing.md) | [Menu-Bar Icon](menu-bar.md) | [Memory System](memory-system.md) | [Token Optimization](token-optimization.md) | [Headroom](headroom.md) | [Tools](tools.md)

### New in v9.0
- **Codex CLI Full Support** — OpenAI Responses API (`/v1/responses`) with SSE streaming, tool-to-shell conversion, session continuity via `previous_response_id`
- **OpenClaw Integration** — `OPENCLAW_MODE=true` rewrites model names with actual provider/model
- **Extended Thinking Passthrough** — `reasoning_content` from Moonshot/DeepSeek emitted as thinking blocks; `anthropic-beta` header forwarded to native providers
- **Universal Tool Call Extractor** — Parses XML/JSON tool calls from model text output (Minimax, Qwen, GLM, Llama, Mistral, DeepSeek, GPT-OSS — 10 formats)
- **Files API** — `POST/GET/DELETE /v1/files` with local filesystem storage and multipart upload
- **Citations API** — Anthropic citations preserved through format conversion
- **PDF/Document Input** — Base64 document and image blocks pass through to supporting providers
- **Provider Capabilities Registry** — Categorizes providers by thinking support (native, reasoning_content, none)
- **Prompt Cache Injection** — Provider-side `cache_control` breakpoints for Anthropic-compatible providers

### New in v8.0
- **Graphify Integration** — Knowledge graph-powered routing with god node detection and community cohesion
- **Distill Compression** — Structural similarity, delta rendering, and smart dedup for tool outputs
- **Routing Telemetry** — SQLite-backed decision recording with quality scoring and latency tracking
- **Admin Hot-Reload** — `POST /v1/admin/reload` reloads config + resets circuit breakers without restart
- **Large Payload Passthrough** — Smart cloning skips base64 media that will be discarded
- **Performance Timer** — Per-request timing breakdown with `PERF_TIMER=true`
- **Headroom Auto-Rebuild** — Always runs latest code on `npm start`

### Deployment & Production
- [Docker](docker.md) | [Production](production.md) | [API Reference](api.md)

### Help & Development
- [Troubleshooting](troubleshooting.md) | [FAQ](faq.md) | [Testing](testing.md) | [Contributing](contributing.md)

---

## Documentation Structure

This documentation is organized into focused guides:

1. **Getting Started** - Installation and basic configuration
2. **IDE & CLI Integration** - Connect to Claude Code, Codex CLI, and Cursor
3. **Core Features** - Deep dives into capabilities
4. **Deployment** - Production setup and operations
5. **Support** - Troubleshooting and community resources

Each guide is self-contained but cross-linked where relevant.

---

**Need help?** Check [Troubleshooting](troubleshooting.md) or visit [GitHub Discussions](https://github.com/Fast-Editor/Lynkr/discussions).
