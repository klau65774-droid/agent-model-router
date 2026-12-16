<div align="center">

# agent-model-router

**Pick once before turn one. Keep the model and effort pinned.**

[![Version](https://img.shields.io/badge/version-2.4.0-24292f?style=flat-square)](package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square)](package.json)
[![MIT](https://img.shields.io/badge/license-MIT-24292f?style=flat-square)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-24292f?style=flat-square)](package.json)
[![Router checks](https://github.com/klau65774-droid/agent-model-router/actions/workflows/router-checks.yml/badge.svg)](https://github.com/klau65774-droid/agent-model-router/actions/workflows/router-checks.yml)
[![MCP](https://img.shields.io/badge/MCP-stdio-6554c0?style=flat-square)](mcp-server.mjs)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

[Numbers](#numbers) · [Examples](#before--after) · [Install](#install--setup) · [CLI](#cli-commands-and-flags) · [MCP](#mcp-tools) · [Uninstall](#uninstall)

**agent-model-router v2.4.0** · [`rules-v3.4.0`](router.mjs) · [15 clients](lib/clients.mjs) · [11 MCP tools](mcp-server.mjs) · [Auto-Proxy](lib/auto-proxy.mjs)

> **98/98 primary labels correct** · **0/98 constraint violations** · Simulated session latency **−4.312%** · Simulated cost **+4.017%**
>
> **And yet** the rules undershot the required tier or effort in **0/22** comparable critical cases. [Lock tests](test/session-lock.test.mjs) keep the original pin even on forced recalculation. Live switch and cache invalidation rates remain unmeasured. <!-- TODO: fill verified metric -->

[98 synthetic cases](eval/cases.jsonl) in 47 groups. [Frozen predictions](eval/baseline.json) from `4d9cffe` vs current rules for classification. Current `off` vs `active` on 82 comparable pairs for time and cost. [Evaluation report](docs/evaluation.md)

A one-character fix can cost a turn on your most expensive model.<br>
Switch models mid-session and you risk losing the cached prefix and the thread of the fix.<br>
`agent-model-router` reads local model declarations. Give it the IDs your host can use, the task and optional workspace signals.<br>
Route before the first request. Pin the result. Reuse the session ID.

## Numbers

### Frozen policy vs current rules

[Replay](eval/evaluate.mjs) grades the old Kimi and Claude catalogs against their own snapshots. Both policies share the [tool fixtures](eval/fixtures.mjs). Each semantic group stays in one split.

| Split | Policy | Correct | Violations | Feasible but missed | Too high | Too low |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| tuning | `4d9cffe` | 35/63 | 7/63 | 0/63 | 15/53 | 8/53 |
| tuning | `rules-v3.3.0` | 63/63 | 0/63 | 0/63 | 3/57 | 0/57 |
| holdout | `4d9cffe` | 10/35 | 4/35 | 0/35 | 14/30 | 5/30 |
| holdout | `rules-v3.3.0` | 35/35 | 0/35 | 0/35 | 0/31 | 0/31 |
| All | `4d9cffe` | 45/98 | 11/98 | 0/98 | 29/83 | 13/83 |
| All | `rules-v3.3.0` | **98/98** | **0/98** | **0/98** | **3/88** | **0/88** |

A correct class can still get the wrong model. Only compliant, nonempty recommendations count toward the last two columns. Either tier or effort can fall outside its labeled band. Of 32 cases labeled `critical`, 22 got compliant picks and 10 had no feasible model. All 3 overshoots were in tuning, on `release-notes-3` and `no-work-schedule-1` / `no-work-schedule-2`.

| Primary task | Cases | Tuning, old → current | Holdout, old → current |
| --- | ---: | ---: | ---: |
| `agentic` | 8 | 4/6 → 6/6 | 2/2 → 2/2 |
| `analysis` | 12 | 5/8 → 8/8 | 0/4 → 4/4 |
| `chat` | 4 | 2/2 → 2/2 | 1/2 → 2/2 |
| `code` | 10 | 4/7 → 7/7 | 3/3 → 3/3 |
| `extract` | 16 | 4/10 → 10/10 | 0/6 → 6/6 |
| `knowledge` | 12 | 2/6 → 6/6 | 3/6 → 6/6 |
| `multimodal` | 10 | 5/6 → 6/6 | 1/4 → 4/4 |
| `reasoning` | 8 | 3/6 → 6/6 | 0/2 → 2/2 |
| `translate` | 10 | 5/8 → 8/8 | 0/2 → 2/2 |
| `writing` | 8 | 1/4 → 4/4 | 0/4 → 4/4 |

### New sessions, same simulated workload

[The experiment](eval/experiment.mjs) injects cross-layer changes for `code` and `agentic`, document changes elsewhere, and two rate limits on the preferred endpoint every 11 cases starting with the first. Both arms use the same demand and reference frontier. Only pairs with two modeled picks contribute to the means.

| Split | Mode | Mean ms | Mean USD | On frontier | Health substitutions |
| --- | --- | ---: | ---: | ---: | ---: |
| tuning | `off` | 114534.788 | 0.20441578 | 53/53 | 0 |
| tuning | `active` | 109044.355 | 0.21252049 | 53/53 | 5 |
| holdout | `off` | 71718.742 | 0.05670893 | 29/29 | 0 |
| holdout | `active` | 69634.150 | 0.05918058 | 29/29 | 3 |
| All | `off` | 99392.528 | 0.15217799 | 82/82 | 0 |
| All | `active` | 95106.600 | 0.15829052 | 82/82 | 8 |

`active` changed 9/98 opening picks (9.18%). The safety check found 0 regressions. The broader critical slice includes hard constraints and elevated impact (41 cases). `off` and `shadow` agreed on 98/98 predictions. Both experiment arms scored Brier 0.033156 and ten-bin ECE 0.144796 for primary classification.

### Two things the table does not show

1. **An empty result can be correct.** The [audit suite](test/audit-regressions.test.mjs) accepts an estimated USD 0.089 at that cap and rejects the same job at 0.088999. An uncounted attachment with a budget yields `incomplete`. The [chaos suite](test/chaos-and-evolution.test.mjs) checks stale writers, corrupt locks and provider changes.
2. **The rule author also labeled the fixtures.** The [report](docs/evaluation.md) has zero matched executions. Production success, billed cost and measured inference P50/P95 are unknown. <!-- TODO: fill verified metric -->

**Choose for the work before turn one. Keep that choice for the session.** A lower bill or a faster response is a possible side effect. This run traded money for time.

```bash
node eval/replay.mjs --check --compare-vnext
```

## Before / after

Two prompts from [the case file](eval/cases.jsonl), rerun with an explicit client pool. The control allows only the flagship. The second run adds a lite model. These are separate CLI examples with catalog IDs, independent of the frozen benchmark. Use fresh session IDs. The examples reuse `task.json` for different inputs. Keep your own files separate. The two output blocks show the exact `policy.gate.after` objects from [`decide`](router.mjs).

### Extract two fields · `equipment-table-2`

```bash
node router.mjs decide "Pull the asset ID and quantity from the source rows and emit CSV." --allowed-models gpt-6.2-astra --mode off --json
node router.mjs decide "Pull the asset ID and quantity from the source rows and emit CSV." --allowed-models gpt-6-luna,gpt-6.2-astra --mode off --session equipment-table-2 --lock --json
```

```json
{"model":"gpt-6-luna","tier":"lite","effort":"low","apiParams":{"reasoning":{"effort":"low"}}}
```

**Before** `gpt-6.2-astra / low`. **After** `extract`, complexity 14, low impact, no HOLD. The flagship takes an 8-point low-effort penalty. Luna wins 75.2 to 52.3. `lock.status` is `pinned`.

### Migrate a production database · `production-migration-2`

Save the engineering signal from [the experiment](eval/experiment.mjs) as `task.json`. This fixes the workspace input across machines.

```json
{
  "workspaceRadar": {
    "dominantDomain": "api_backend", "confidence": 0.9,
    "blastRadiusScore": 0.85, "crossLayerCoupling": true,
    "churnHotspotScore": 0.5, "structuralRiskScore": 0.4
  }
}
```

```bash
node router.mjs decide "Migrate the production database with zero downtime and a rollback plan." --allowed-models gpt-6.2-astra --mode off --json
node router.mjs decide "Migrate the production database with zero downtime and a rollback plan." --allowed-models gpt-6-luna,gpt-6.2-astra --context task.json --mode active --session production-migration-2 --lock --json
```

```json
{"model":"gpt-6.2-astra","tier":"flagship","effort":"max","apiParams":{"reasoning":{"effort":"max"}}}
```

**Before and after** `gpt-6.2-astra / max`. The `code` base is 42. System constraints add 25 and the radar adds 7. Production impact independently forces `max`. HOLD prefers `flagship`. `vnext.safetyFloor` keeps that tier. `tierRaised` is `false` because the flagship already led.

```bash
node router.mjs decide "Translate this heading." --session production-migration-2 --force-reroute --json
```

Now `lock.status` is `locked`. Astra stays. `escalationAdvice.recommendedNextModel` names Luna for a fresh session.

## Local clients and the model catalog

A static catalog goes stale. A config file can also list a model your account cannot run. [Discovery](lib/clients.mjs) looks for a config file or a known directory. It reads declared IDs and infers a profile from the first hint, falling back to the client default. It never queries subscriptions. Pass verified IDs through `--allowed-models` or `availableModels` to enforce the list.

- **JSON / JSONC** reads `model`, `defaultModel`, `availableModels`, `models` (strings, object IDs or map keys) and keys in `provider.*.models`.
- **TOML** reads double-quoted `model` values at the top level and in `[profiles.*]`. With a global Codex config, it also reads sibling `*.config.toml` files.

Project paths start at `<repo-root>`. A dash means global only. `<app>` and `<xdg>` are defined in the configuration table. `<storage>` stands for `<app>/Code/User/globalStorage`. `mcpServers` uses `command` and `args` unless marked otherwise.

| Client · ID | Discovery · default | Global config | Project config | MCP entry |
| --- | --- | --- | --- | --- |
| Claude Code · `claude-code` | JSON · `claude` | `~/.claude.json` | `.mcp.json` | `mcpServers` |
| Codex CLI · `codex` | TOML · `openai` | `~/.codex/config.toml` | `.codex/config.toml` | `mcp_servers` |
| Google Antigravity · `antigravity` | JSON · `all` | `~/.gemini/config/mcp_config.json` | `.agents/mcp_config.json` | `mcpServers` |
| Kimi Code · `kimi-code` | JSON · `kimi` | `~/.kimi-code/mcp.json` | `.kimi-code/mcp.json` | `mcpServers` + `transport: stdio` |
| Gemini CLI · `gemini-cli` | JSON · `gemini` | `~/.gemini/settings.json` | `.gemini/settings.json` | `mcpServers` |
| Qwen Code · `qwen-code` | JSON · `qwen` | `~/.qwen/settings.json` | `.qwen/settings.json` | `mcpServers` |
| OpenCode · `opencode` | JSONC · `all` | `<xdg>/opencode/opencode.json` | `opencode.json` | `mcp` + `type: local` |
| Cursor · `cursor` | JSON · `all` | `~/.cursor/mcp.json` | `.cursor/mcp.json` | `mcpServers` |
| Windsurf · `windsurf` | JSON · `all` | `~/.codeium/windsurf/mcp_config.json` | — | `mcpServers` |
| VS Code / Copilot · `vscode` | JSONC · `all` | `<app>/Code/User/mcp.json` | `.vscode/mcp.json` | `servers` + `type: stdio` |
| Trae · `trae` | JSON · `cn` | `<app>/Trae/User/mcp.json` | `.trae/mcp.json` | `mcpServers` |
| Cline · `cline` | JSON · `all` | `<storage>/saoudrizwan.claude-dev/settings/cline_mcp_settings.json` | — | `mcpServers` |
| Roo Code · `roo-code` | JSON · `all` | `<storage>/rooveterinaryinc.roo-cline/settings/mcp_settings.json` | — | `mcpServers` |
| Zed · `zed` | JSONC · `all` | `<xdg>/zed/settings.json` | `.zed/settings.json` | `context_servers` + `command.path` |
| Claude Desktop · `claude-desktop` | JSON · `claude` | `<app>/Claude/claude_desktop_config.json` | — | `mcpServers` |

[Catalog](models/catalog.json) schema 3, dated 2026-11-28. `policy` warns after 180 days. `all` has 32 entries including retired `grok-4.1-fast`. `cn` groups `kimi`, `deepseek`, `qwen`, `glm`, `minimax` and `doubao`. `us` groups `claude`, `openai`, `gemini` and `xai`.

Each entry maps `id` to `provider`, `apiModel`, `apiProtocol` and `thinking`. Ranking reads `tier`, five `caps` scores, `modalities`, `contextK`, `priceIn`, `priceInCached`, `priceOut` and `speedTps`. Built-ins omit `tools`. Supply a verified custom `models` array for required tools. It replaces the catalog. [Metadata checks](lib/metadata.mjs) restrict IDs and labels and discard free-form custom notes.

[Allowlist matching](lib/session-lock.mjs) searches the full catalog or your replacement. It tries exact IDs, then normalized aliases (provider prefix, date or `latest` suffix, punctuation). Unknown IDs get inferred capabilities, tools and prices, `catalogMatch: "fallback"` and a degraded report. Inspect the snapshot with `node router.mjs models --profile all`. Verify inferred entries with your provider. Use `clientModelId` for the host spelling and `apiModel` for the endpoint.

`apiParams` follows the endpoint protocol. OpenAI Responses uses `reasoning.effort`, Anthropic uses adaptive thinking and `output_config.effort`, and Gemini maps `max` to `high` in `generation_config.thinking_level`. Kimi Chat maps `medium` to `high`. Binary protocols can disable thinking at `low`. `always` thinking and the `default` protocol return `{}`.

## Task profile and workspace radar

[The classifier](lib/task-profile.mjs) looks for the requested output. It skips fenced code, quoted examples, marked source material and negated actions. `context.goal` separates instructions from material. An explicit `taskType` wins. Otherwise up to two close secondary tasks share 25% of the capability weights. The primary keeps 75%. The dimensions are reasoning, coding, Chinese, writing and agentic work.

Complexity, ambiguity, failure impact and input size are independent. Proofs, distributed changes, steps and constraints raise complexity. Initial effort changes at 25, 40 and 70 (`low` → `medium` → `high` → `max`). Translation, extraction and chat start capped at `medium`. High impact forces `max`. HOLD can raise effort alone on clear, medium-impact tasks in those three classes. Otherwise it can also prefer `pro` or `flagship`. Read `policy.holdReasons` for the trigger. Compare `policy.gate.before` with `policy.gate.after` for the effect.

### Give the router a budget

Save this [context](lib/context.mjs) as `task.json` for this example. `inputTypes` overrides inference and accepts `text`, `code`, `document`, `table`, `json`, `image`, `audio` and `video`. Every ID in `requiredTools` must appear on the model.

```json
{
  "goal": "Translate the header into Chinese.",
  "taskType": "translate", "inputTypes": ["document"], "requiredTools": [],
  "inputTokens": 100000, "expectedOutputTokens": 10000, "cacheHitRate": 0,
  "failureImpact": "low", "budget": {"maxEstimatedUsd": 0.14}
}
```

```bash
node router.mjs explain "Translate the header into Chinese." --profile kimi --context task.json
```

The window (`contextK × 1000`) must fit input plus output. Without an output estimate the router reserves `ceil(1.6 × input)` total. It estimates inline text from CJK characters, other characters and word count. Budgets require billable output including reasoning, plus total input for uncounted documents or media. Missing counts yield `incomplete` and `missingFields`. A complete request with no fit yields `no_eligible_models`.

### What changed in this checkout?

[Workspace radar](lib/workspace-radar.mjs) reads Git status, line counts against HEAD and up to 20 recent commits. It tracks up to 500 files, extension ratios, hotspots and six domains (`ui`, `api_backend`, `systems_native`, `data_schema`, `infra_ci`, `docs`). Three layers or a sensitive path such as a migration can flag cross-layer coupling. Optional `structural` sampling checks nesting and concurrency markers in up to 8 changed files under 64 KiB each.

For `code`, `agentic` and `analysis`, the active calculation adds up to 12 complexity points. Risk is confidence times 55% blast radius, 25% churn and 20% structural risk. Engineering changes can also shift weights toward coding. The online scan budget tops out at 45 ms. Slow Git falls back to bounded index metadata or a shallow directory scan. Ordinary directory entries count as zero edits. Check `degraded`.

## Cost, latency and calibration

**One request.** [Hard budget checks](router.mjs) use USD per million tokens. Mix regular and cached input rates by `context.cacheHitRate` (0–1). Missing cache rates get no discount. Multiply by input count, add billed output at `priceOut`, divide by one million. Equality passes. Missing prices fail a budget check.

**One session.** [The simulator](lib/physics-sim.mjs) projects 3–10 turns from complexity and workspace risk. It samples long prompts, grows context with each answer and follow-up, and excludes the new follow-up from cache reuse. `vnext.promptCacheHitRatio` overrides the simulation assumption. Risk lowers reuse.

```text
TTFT (ms) = baseTtftMs + 1000 × effectivePrefillTokens / prefillTps
tokens/s  = decodeTps / (1 + kvDecayAlpha × max(0, ctxLen / contextSweetSpot − 0.5))
turn (ms) = TTFT + 1000 × estOutputPerTurn / (tokens/s)
```

`vnext.candidates` exposes per-turn cost, peak context, overflow and dominance. The Pareto frontier compares quality, time and cost. `vnext.roles` lists `balancedOptimal`, `highestCeiling`, `fastestViable` and `cheapestViable`. The last two require at least 80% of peak quality and no projected overflow. Time to first token (TTFT), total time, cost, overflow and same-tier dominance add soft penalties. Missing physics data earns no penalty or frontier place.

**Observed outcomes.** [Calibration](lib/calibration.mjs) adjusts ranking from success, failure and measured retries. It does not fit speed or price curves. `--calibrate` groups matched, non-shadow executions of the current policy by task and model. At 20 known outcomes it combines a quality-based prior of strength 5 with observed successes. The Beta-Binomial posterior includes an approximate 95% interval. Score changes stay within −12 to +10. Smaller samples keep heuristic scores. `temperature` only rescales classification confidence.

## Session locks, guard and proxy

### Pin one decision

[`SessionLockStore`](lib/session-lock.mjs) keys a pin by the first 32 hex characters of a SHA-256 session digest. CLI and Hook can share a file. Each write takes an exclusive lock, reloads existing pins and publishes by rename. MCP keeps pins in one server process. Pass the original `sessionId` on every turn. `lock: true` without an ID uses `default`. Separate conversations need separate IDs.

- `pinned` saves the model, client ID, effort, tier, allowlist and endpoint digest. `locked` reuses the choice with `scoreKind: "locked"` and an empty ranking. A failed save can return `unavailable` with `locked: false`.
- If the pinned ID leaves the allowlist, its provider, API model or protocol changes, or a hard check fails, the router returns `constraint_conflict`. `recommendation` becomes `null` and the pin survives. Inspect `filteredOut`. If `escalationAdvice.shouldStartFreshSession` is true, start a new session before applying advice. `--force-reroute` / `forceReRoute` leaves the existing pin intact.
- To override a choice, start a fresh ID. In MCP, `pin_model` rejects a second pin. Call `unlock_session` with the original ID to release it, then pin explicitly. Omitting the ID only lists locks. The CLI cannot release a session pin. Embedded hosts can call `store.unlock(sessionId)`.

### Detect unhealthy endpoints and repeated failures

[The guard](lib/session-guard.mjs) inspects up to 256 KiB across the base log and two recent shards. It tracks models and providers over 15 minutes. Two qualifying failures within 120 seconds or a single `quota_exhausted` open a circuit. Backoff starts at 30 seconds and doubles up to 300. A half-open probe needs observed success to close the circuit. A new active session can choose a healthy peer in the same tier, preferring another provider.

The guard compares hashed character triples with recent requests, retry language, shortening and failed runs. At `thrashingScore ≥ 0.7` it advises a fresh session. `recommendedNextModel` can be `null`. On a pinned route, inspect `vnext.lockHealth` and `vnext.advisoryOnly` when present. [The router](router.mjs) enforces pins on its own replies. It cannot see a client switching models outside this path.

### Enforce the choice outside the prompt

For **Codex only**, [config locking](lib/clients.mjs) sets top-level `model` and `model_reasoning_effort`. Preview first. Remove `--dry-run` to write. Plain `unlock-client codex` removes only the effort key. `--restore-backup` replaces the whole file with the latest `.bak`. Check it before restoring.

```bash
node router.mjs lock-client codex --model gpt-6.2-astra --effort high --dry-run --json
node router.mjs unlock-client codex --restore-backup --dry-run --json
```

Use the optional [loopback proxy](lib/lock-proxy.mjs) when a client accepts a custom base URL and you need to enforce a fixed choice on the wire. Skip it if your host already applies the pin. Pick an upstream and model you can actually use.

```bash
node router.mjs lock-proxy --upstream https://api.openai.com --model gpt-6.2-astra --effort high --protocol auto --port 8787
```

Point the client at `http://127.0.0.1:8787/v1`. The proxy rewrites JSON POST objects containing `model`. It sets `reasoning.effort` for Responses, `reasoning_effort` for Chat or adaptive thinking and `output_config.effort` for Anthropic. It preserves message and tool values, passes other payloads through and streams responses including SSE. Check `GET /__amr/status` for counters. `upstreamHost` stays `null`.

## Feedback, replay and rule changes

### Record what ran

```bash
node router.mjs decide "Extract the customer IDs." --profile claude --record --json
```

If `recording.status` is `failed`, the recommendation can still be present. There is no ID to join. Otherwise copy the returned `routeId` into `feedback-request.json`. Use the actual catalog ID. The example shows a failed test. Submit it only if it matches the run. [The schema](lib/feedback.mjs) has no “too high” or “too low” field. Record `adopted: false` and the model you used instead. To track a failed pick followed by escalation, record the failure first, then create a new route ID for the retry in a fresh session.

```json
{
  "routeId": "cd72ac87-c293-4c77-9d4e-3c56af02c9d8",
  "actualModel": "claude-haiku-5-5",
  "adopted": true,
  "outcome": {
    "status": "failure",
    "criterion": {"source": "test", "description": "Expected IDs did not match"}
  },
  "metrics": {"costUsd": {"kind": "missing", "value": null}}
}
```

```bash
node router.mjs feedback feedback-request.json
node router.mjs stats --days 30
node router.mjs decide "Extract the customer IDs." --profile claude --calibrate --json
node eval/replay.mjs --check --feedback ~/.agent-model-router/feedback.jsonl
```

In Windows PowerShell, pass `"$HOME/.agent-model-router/feedback.jsonl"` as the `--feedback` path. Keep the same log across both commands.

- `routeId` plus `adopted` records preference alone. Executions require `actualModel`. `success` and `failure` require a criterion from `test`, `validator`, `human_review` or `user_confirmation`. `unknown` stays out of the success denominator. Failures can include `errorCode` (`429`, `rate_limit`, `timeout`, `quota_exhausted`).
- Mark `retries`, `inputTokens`, `outputTokens`, `latencyMs` and `costUsd` as `measured`, `estimated` or `missing` (null). Report totals across retries. Only measured cost and latency count. [Feedback examples](docs/feedback.md) show the input format. Current writes replace criterion text with `[redacted]`.
- [Replay](eval/replay.mjs) reruns the labeled cases. It joins local feedback by ID and policy, keeping the latest execution and preference separately. Shadow routes, different models and preference-only events stay out of execution metrics. Raw prompts are absent, so the log cannot reconstruct past prompts.

### Test a candidate before adopting it

```bash
node eval/replay.mjs --check
node eval/replay.mjs --check --compare-vnext
node eval/evolve.mjs --dry-run --seed 20261212
node eval/evolve.mjs --out-dir ~/amr-review
```

[Experiment](eval/experiment.mjs) rejects hard violations, missed picks and critical regressions in classification, bands, HOLD, tier or effort. [Evolution](eval/evolve.mjs) searches `qualityShift`, `maxPhysicsPenalty` and `temperature` with grouped five-fold validation. It resamples paired semantic groups 2,000 times. The out-of-fold 95% utility interval must clear zero, holdout utility must not fall, safety checks must pass and any requested log must exist. Inspect `valid` and `reviewRequired`. Review and merge `vnext` manually. No automatic deployment.

## How it works

### Decision ladder

1. Resolve host options, profile, preset, catalog and allowlist. Look up the session pin.
2. Separate goal from material. Derive task, impact, ambiguity, effort and window demand. Explicit `shadow` or `active` can read workspace and health signals.
3. Reject retired entries and candidates that fail a modality, tool, window or budget check. Read `filteredOut` for reasons.
4. Rank by quality, cost and speed. `balanced` weights them 52/33/15. `max` uses `quality`. Apply optional calibration. Simulate session pressure and endpoint health when enabled.
5. Apply HOLD. In `active`, protect the `off` tier for elevated impact, HOLD, `max`, budget, tool, media or long-context requests. Consider healthy same-tier substitutes for a new session.
6. Return the recommendation and protocol parameters. Pin on request, or automatically in `active` with a session ID. Recheck any existing pin before returning it. The host applies the result. In JavaScript, reuse one `SessionLockStore` with `await routeOnline(prompt, options, store)`. A standalone `decide(prompt, options)` does not manage locks.

### Fast, with limits

- Hard filters run before scoring. A soft penalty cannot restore a rejected model.
- HOLD can prefer a higher tier only when one qualifies.
- Shadow projections never replace the base recommendation. A live pin takes precedence.
- No healthy alternative is a valid outcome. Start a fresh session before switching.

### Codebase map

| Files | Responsibility |
| --- | --- |
| [router.mjs](router.mjs) · [mcp-server.mjs](mcp-server.mjs) | CLI, Hook, `decide`, `routeOnline`, ranking and protocol mapping · stdio tools |
| [catalog.json](models/catalog.json) · [metadata.mjs](lib/metadata.mjs) | Provider snapshots · public fields and IDs |
| [clients.mjs](lib/clients.mjs) · [register-mcp.mjs](scripts/register-mcp.mjs) | Discovery, Codex settings · MCP registration |
| [task-profile.mjs](lib/task-profile.mjs) · [context.mjs](lib/context.mjs) · [workspace-radar.mjs](lib/workspace-radar.mjs) | Intent and effort · input contract · Git aggregates |
| [physics-sim.mjs](lib/physics-sim.mjs) · [calibration.mjs](lib/calibration.mjs) | Turn simulation and frontier · posteriors and score bounds |
| [session-lock.mjs](lib/session-lock.mjs) · [session-guard.mjs](lib/session-guard.mjs) · [lock-proxy.mjs](lib/lock-proxy.mjs) | Aliases and pins · circuits and retry advice · HTTP rewriting |
| [feedback.mjs](lib/feedback.mjs) · [evaluate.mjs](eval/evaluate.mjs) · [replay.mjs](eval/replay.mjs) | Event storage · grading and attribution · reports |
| [fixtures.mjs](eval/fixtures.mjs) · [capture-baseline.mjs](eval/capture-baseline.mjs) | Grouped inputs and hashes · historical predictions |
| [experiment.mjs](eval/experiment.mjs) · [evolve.mjs](eval/evolve.mjs) | Paired comparisons · offline tuning and review |
| [install.sh](install.sh) · [install.ps1](install.ps1) · [SKILL.md](skills/model-router/SKILL.md) | Platform installers · optional agent instructions |

## Install & setup

[Node.js ≥18](package.json). Zero external runtime dependencies. Skip `npm install`. Run from the checkout and keep it in place after registration.

```bash
git clone https://github.com/klau65774-droid/agent-model-router.git
cd agent-model-router
node router.mjs clients --installed-only --json
node router.mjs connect --dry-run
```

### Register all detected clients

Choose one installer. Both check Node and run `scripts/register-mcp.mjs --auto --router-dir` with the checkout path. They write global MCP entries, leave Skills alone and propagate registration failure. For selected clients only, skip both installers.

**macOS / Linux / Git Bash** · [install.sh](install.sh)

```bash
bash install.sh
```

**Windows PowerShell** · [install.ps1](install.ps1)

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

### Register selected clients

[The registration script](scripts/register-mcp.mjs) and `connect` share the same writers. Preview, then run only the lines you need. Explicit IDs can create missing configs. Use `--scope project --project-dir` with the target project directory for any of the 11 project entries above.

```bash
node scripts/register-mcp.mjs --list --json
node scripts/register-mcp.mjs --auto --dry-run
node scripts/register-mcp.mjs --clients codex,antigravity --dry-run --json
node scripts/register-mcp.mjs --clients codex --profile openai
node scripts/register-mcp.mjs --clients antigravity --profile all
node router.mjs connect --scope project --project-dir . --clients codex,antigravity --dry-run
```

Each line below targets one global config.

```bash
node router.mjs connect --clients claude-code
node router.mjs connect --clients kimi-code
node router.mjs connect --clients gemini-cli
node router.mjs connect --clients qwen-code
node router.mjs connect --clients opencode
node router.mjs connect --clients cursor
node router.mjs connect --clients windsurf
node router.mjs connect --clients vscode
node router.mjs connect --clients trae
node router.mjs connect --clients cline
node router.mjs connect --clients roo-code
node router.mjs connect --clients zed
node router.mjs connect --clients claude-desktop
```

Existing files get a sibling `.bak` before replacement. Later edits can overwrite it. Registration refuses malformed JSON or JSONC and saves `.corrupt.bak` outside dry runs. JSONC is serialized as JSON, losing comments. Codex updates the named TOML section and its subtables. Inspect backups before sharing or restoring them.

### Manual MCP configuration

Replace `<repo-root>` with the resolved checkout directory. Merge only the named entry into existing settings. Restart or reload the client.

**Codex CLI** · `~/.codex/config.toml`

```toml
[mcp_servers.agent-model-router]
command = "node"
args = ["<repo-root>/mcp-server.mjs", "--profile", "openai", "--client", "codex"]
```

**Google Antigravity** · `~/.gemini/config/mcp_config.json`

```json
{
  "mcpServers": {
    "agent-model-router": {
      "command": "node",
      "args": ["<repo-root>/mcp-server.mjs", "--profile", "all", "--client", "antigravity"]
    }
  }
}
```

### Optional Skill and Claude Code Hook

Load [`skills/model-router/SKILL.md`](skills/model-router/SKILL.md) through your host’s Skill directory. It tells the agent when to call `route_prompt`, how to read HOLD and when to fall back to the CLI or continue without advice. For Claude Code, copy it only if the destination is unused.

```bash
mkdir -p ~/.claude/skills
test -e ~/.claude/skills/model-router || cp -R skills/model-router ~/.claude/skills/
```

```powershell
if (-not (Test-Path ~/.claude/skills/model-router)) {
  New-Item -ItemType Directory -Force ~/.claude/skills | Out-Null
  Copy-Item -Recurse ./skills/model-router ~/.claude/skills/
}
```

For advice on prompt submission, merge this Hook into `~/.claude/settings.json`. Replace the path placeholder. [Hook handling](router.mjs) accepts `prompt` or `message`, `context` and `session_id` or `sessionId`. It returns `additionalContext` for the host, or `{}` on errors and prompt-only inputs shorter than 8 characters.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {"hooks": [{"type": "command", "command": "node \"<repo-root>/router.mjs\" hook --profile claude"}]}
    ]
  }
}
```

### Smoke test

```bash
node router.mjs policy
node router.mjs decide "Extract the customer IDs." --profile claude --mode off --json
```

Look for `rules-v3.3.0` and `profile.taskType.value` equal to `extract`. Check `registered` with `clients` and verify `tools/list` in the host. Registration makes the tools available. Have the host call `route_prompt` before turn one and apply the pin. That’s it.

## Complete reference

### CLI commands and flags

Run `node router.mjs` followed by a command. [Package binaries](package.json) are `agent-model-router` and `amr`. [The parser](router.mjs) defaults to `decide` with no command. Use UTF-8 stdin or `--` before option-like prompt text. For npm scripts pass flags after `--`, for example `npm run decide -- "Extract IDs." --json`.

| Command / scope | Flags or input | Result · npm script |
| --- | --- | --- |
| `decide [prompt]` | `--json` `--session ID` `--lock` `--lock-file path` `--force-reroute` | Text or JSON decision · `decide` |
| `explain [prompt]` | `--session ID` `--lock-file path` | JSON score breakdown, no new pin · `explain` |
| `hook` | stdin JSON, `--session ID` `--lock` `--lock-file path` | `UserPromptSubmit` advice |
| `decide`, `explain`, `hook` | `--mode` (`off` / `shadow` / `active`) `--context path` `--project-dir dir` `--calibrate` `--log path` | Mode, task, trusted root, feedback calibration |
| `decide`, `hook` | `--record` `--shadow` `--rotate monthly` | Record a UUID or log a shadow decision. With `--shadow`, the CLI prints only the ID line and the Hook returns `{}`. |
| `models` and the three routing commands | `--profile name` `--preset name` `--config path` `--allowed-models id,id` | `models` prints the resolved JSON catalog. Presets affect ranking. |
| `policy` | `--config path` | Rules, snapshot and profiles · `policy` |
| `feedback [file]` | JSON file or stdin, `--log path` `--rotate monthly` | JSON receipt for an existing route |
| `stats` | `--days N` `--since ISO` `--log path` | JSON counts and policy metrics · `stats` |
| `rotate-log` | `--log path` | Split the base log by UTC month and clear it after publication |
| `clients` | `--clients id,id` `--installed-only` | Read-only inspection · `clients` |
| `connect` | `--clients id,id` `--profile name` `--dry-run` | Register selected or detected clients · `connect` |
| `disconnect` | `--clients id,id` `--dry-run` | Remove selected or all registered entries in scope |
| `lock-client codex` | `--model ID` `--effort level` `--dry-run` | Write top-level defaults · `lock-codex` |
| `unlock-client codex` | `--restore-backup` `--dry-run` | Remove effort or restore file |
| Five client commands above | `--scope` (`global` / `project`) `--project-dir dir` `--json` | Global by default, project root defaults to working directory |
| `lock-proxy` | `--upstream URL` `--model ID` `--effort level` `--protocol name` `--port N` `--json` | Loopback listener, port 8787 by default, 0 for a free port · `lock-proxy` |
| [`scripts/register-mcp.mjs`](scripts/register-mcp.mjs) | `--list` / `--inspect`, `--auto`, `--clients id,id`, `--uninstall`, `--router-dir dir`, `--profile name`, `--scope`, `--project-dir`, `--dry-run`, `--json` | Native registration. Legacy form takes `<configPath> <routerDir>` for one stdio JSON file. |

Presets are `balanced`, `quality`, `budget` and `speed`. Config locking and the proxy accept the four effort levels plus `xhigh`, defaulting to `high`. Proxy protocols are `auto`, `openai-responses`, `openai-chat` and `anthropic`. Slashes in flag values above separate alternatives.

### MCP tools

`node mcp-server.mjs` or `npm run mcp` starts [newline-delimited JSON-RPC over stdio](mcp-server.mjs), protocol `2024-11-05`. Startup flags are `--config path`, `--profile name` and `--client id`. A tool’s explicit profile wins over the startup profile, config, client inference and finally `kimi`. `initialize` can infer from `clientInfo.name`. Parse `result.content[0].text` as JSON. When present, `result._meta` carries `escalationAdvice` and `degraded`.

| Tool | Arguments | Action and return fields |
| --- | --- | --- |
| `route_prompt` | `prompt` or `context.goal` / `context.taskType`, `context`, `profile`, `preset`, `availableModels[]`, `mode`, `sessionId`, `lock`, `forceReRoute`, `record`, `calibrate` | `profile`, `recommendation`, `ranking`, `filteredOut`, `policy`, `routeId`, optional `lock`, `recording`, `vnext`, `escalationAdvice` |
| `list_models` | `profile`, `availableModels[]` | Array of IDs, alias matches, providers, protocols, caps, tools, windows, prices, speeds and retirement flags |
| `record_feedback` | `routeId`, `actualModel`, `adopted`, `outcome`, `metrics` | Append evidence. Return `recorded`, `routeId`, `policyVersion`. |
| `get_routing_stats` | `days`, `since`, `policyVersion` | `totalRoutes`, `missing`, `malformed`, `orphaned`, `shadowRoutes`, `unmatchedExecutions`, `adoptionOnly`, `policies` with counts, mean cost, P50/P95 |
| `explain_route` | `prompt` or structured goal/type, `context`, `profile`, `preset`, `availableModels[]`, `mode`, `sessionId`, `calibrate` | Read-only `taskSummary`, `winner`, `candidates`, `holdGate`, `constraints`, `filteredOut` and optional `whitelist` |
| `detect_clients` | `scope`, `clients[]`, `installedOnly` | `currentClient`, `inferredClientProfile`, `configuredProfile`, `scope`, `totalSupported`, `installedCount`, `registeredCount`, `clients` with `configPath: null` |
| `pin_model` | Required `model`, optional `sessionId`, `effort`, `availableModels[]` | `pinned`, `lock`. Defaults to `default` and `high`. |
| `unlock_session` | Optional `sessionId` | `activeLocks` only, or hashed `sessionId`, `unlocked` and remaining `activeLocks` |

Send each frame on its own line to the same server process.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"codex-cli","version":"0.1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"route_prompt","arguments":{"prompt":"Review this PR.","availableModels":["gpt-6-luna","gpt-6.2-astra"],"sessionId":"s1","lock":true}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"unlock_session","arguments":{"sessionId":"s1"}}}
```

### Evaluation, replay and evolution scripts

[Paired repair evaluation](docs/paired-evaluation.md) compares the first attempt from automatic routing with a fixed flagship on the same tasks. A separate historical replay uses 500 public SWE-bench Verified verdicts. Historical model IDs use fallback profiles, so those rates do not measure the current catalog.

With `--mode active --preset balanced`, a new code repair with high reasoning effort and concrete failure evidence can require 75% or 90% of the best feasible candidate's quality score. These thresholds are heuristics. The default shadow mode previews the change in `vnext.projectedWinner`. [Results and trade-offs](docs/repair-routing.md) include the additional historical cost.

| Entry | Options | Contract |
| --- | --- | --- |
| [eval/evaluate.mjs](eval/evaluate.mjs) | `node eval/evaluate.mjs` | JSON totals, Brier, ECE, model matches and regressions |
| [eval/replay.mjs](eval/replay.mjs) · `npm run replay` | `--split` (`tuning` / `holdout`) `--check` `--compare-vnext` `--feedback path` `--out path` | Markdown to stdout or file. `--check` needs holdout. An explicit missing log fails. |
| [eval/capture-baseline.mjs](eval/capture-baseline.mjs) · `npm run baseline` | `--router path` `--mode` (`off` / `shadow`) `--out path` | Verify historical source SHA-256 from Git or a local copy. Emit JSON. Refuses destinations ending in `baseline.json`. |
| [eval/paired.mjs](eval/paired.mjs) · `npm run paired --` | `plan --manifest FILE` or `grade --manifest FILE --attempts FILE [--check]` | Freeze model choices or grade first attempts. A trusted host can call [runPairs](eval/paired-run.mjs) to collect records. |
| [eval/verified-replay.mjs](eval/verified-replay.mjs) | `DATA_DIR [--out NEW_FILE]` | Join decisions to pinned historical results offline. |
| [eval/repair-diagnostics.mjs](eval/repair-diagnostics.mjs) | `DATA_DIR` | Compare price, speed, session penalties and prompt framing on the two evaluation pools without outcome labels. |
| [eval/evolve.mjs](eval/evolve.mjs) | `--dry-run` `--seed N` `--feedback path` `--out-dir dir` | Prints patch and report. Export creates `candidate-tuning-patch.json` and `evolution-report.md` without replacing existing products. |
| [eval/experiment.mjs](eval/experiment.mjs) | `experiment`, `compare`, `safetyLoss`, `metrics` | Library used by replay and evolution. No standalone CLI. |
| [eval/fixtures.mjs](eval/fixtures.mjs) | `loadCases`, `caseInput`, `prediction` | Validate IDs, splits and bands. Expand material and capture type, model, tier, effort and HOLD. |

### Configuration, environment variables and local state

| Setting or path | Default and effect |
| --- | --- |
| `--config router.config.json` | Explicit UTF-8 JSON object. `profile` defaults to `kimi` on CLI, `preset` to `balanced`. Optional `models`, `availableModels`, `vnext`. CLI and tool arguments override corresponding defaults. |
| `--context task.json` | One task’s [validated context](lib/context.mjs). MCP and Hook accept `context` directly. |
| `vnext.mode` | Omitted means an in-memory shadow projection, no automatic scan or guard. `off` skips extensions. Explicit `shadow` reads signals and keeps the base pick in `recommendation`, with `vnext.projectedWinner` for comparison. `active` applies changes to fresh picks and can write guard history. |
| `vnext.radar`, `guard`, `structural`, `prewarm` | Radar and guard enabled for explicit modes that use them. Sampling and prewarm default off. `timeoutMs` 45, `cacheMs` 500. MCP prewarm allows 1,500 ms at startup, refreshes on demand after 1 second and expires at 2 seconds. `cacheMs: 0` disables reuse. |
| `vnext` [limits](lib/physics-sim.mjs) | `maxTtftMs` 1500, `maxSessionLatencyMs` 90000, `maxSessionCostUsd` 0.15, `maxPhysicsPenalty` 6, `qualityShift` 0, `temperature` 1, `promptCacheHitRatio` falls back to `context.cacheHitRate` |
| `AMR_FEEDBACK_LOG` | `~/.agent-model-router/feedback.jsonl`. `--log` takes priority. `--record` saves a recommendation. `--shadow` forces shadow mode and writes a shadow event. |
| `AMR_LOG_ROTATION` | `none` by default. `monthly` writes `feedback-YYYY-MM.jsonl`. `--rotate` takes priority. Stats read the base and shards. |
| `AMR_SESSION_LOCK_FILE` | CLI / Hook `~/.agent-model-router/session-locks.json`. `--lock-file` takes priority. MCP uses memory. |
| `<log>.<workspaceHash>.guard.json` | Hashed request features, numbers and probe leases beside the log. Guard, session and feedback writers use `.lock` files. |
| `APPDATA`, `XDG_CONFIG_HOME` | `<xdg>` is `XDG_CONFIG_HOME` or `~/.config`. `<app>` uses `APPDATA` or `~/AppData/Roaming` on Windows, `~/Library/Application Support` on macOS and `<xdg>` elsewhere. |
| `GIT_TERMINAL_PROMPT`, `GIT_NO_LAZY_FETCH` | Radar sets 0 and 1 respectively on Git child processes. |
| `AMR_BENCH_COLD`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>` | Test harness only. `AMR_BENCH_COLD=1` disables the first benchmark’s cache. The numbered settings scope Git trust to a temporary fixture. |
| `HOME`, `USERPROFILE`, `LOCALAPPDATA` | Tests isolate installer homes. Runtime home paths come from Node’s `homedir()`. |

To compare a projected winner with the base pick, save this as `router.config.json` and inspect `winner` and `vnext.projectedWinner`.

```json
{
  "profile": "all", "preset": "balanced",
  "vnext": {
    "mode": "shadow", "radar": true, "guard": true,
    "structural": false, "prewarm": false, "timeoutMs": 45, "cacheMs": 500
  }
}
```

```bash
node router.mjs explain "Review this PR." --config router.config.json
```

## Testing, verification, limitations, privacy & license

### Tests and CI

```bash
npm test
node eval/evaluate.mjs
node eval/replay.mjs --check
node eval/replay.mjs --check --compare-vnext
node eval/evolve.mjs --dry-run
```

[Router checks](.github/workflows/router-checks.yml) runs on pull requests and manual dispatch across Ubuntu, macOS and Windows with Node 18.20.8 and 24.14.0. It also rebuilds the pinned policy in `off` and `shadow` and deep-compares both against the frozen JSON. A full clone supplies the historical source. [Host integration results](docs/integration-test.md) identify the versions and mock endpoints tested.

| Suite | Tests | What it checks |
| --- | ---: | --- |
| [router.test.mjs](test/router.test.mjs) | 16 | Intent boundaries, effort, HOLD, hard filters, protocols, calibration |
| [clients.test.mjs](test/clients.test.mjs) | 7 | Discovery, overlays, JSONC, registration, backups, legacy mode |
| [session-lock.test.mjs](test/session-lock.test.mjs) | 5 | Aliases, fallback, allowlists, conflicts, reload and release |
| [lock-proxy.test.mjs](test/lock-proxy.test.mjs) | 5 | Codex restore, loopback binding, request rewriting and SSE |
| [integration.test.mjs](test/integration.test.mjs) | 17 | CLI, Hook and MCP round trips, rotation, attribution and errors |
| [audit-regressions.test.mjs](test/audit-regressions.test.mjs) | 18 | Exact budgets, protocol parity, corrected feedback, interrupted rotation and installers |
| [chaos-and-evolution.test.mjs](test/chaos-and-evolution.test.mjs) | 21 | Prediction hashes, malformed state, privacy, Git deadlines, physics, circuits, concurrent pins and deterministic tuning |
| [paired.test.mjs](test/paired.test.mjs) · [paired-run](test/paired-run.test.mjs) · [paired-grade](test/paired-grade.test.mjs) · [verified-replay](test/verified-replay.test.mjs) | 14 | Plans, host isolation contract, paired first attempts, historical verdicts |
| [repair-routing](test/repair-routing.test.mjs) · [repair-diagnostics](test/repair-diagnostics.test.mjs) | 8 | Repair intent, relative quality, calibration, constraints, locks, diagnostics |
| [repair-utility](test/repair-utility.test.mjs) · [repair-invariants](test/repair-invariants.test.mjs) · [session-cost](test/session-cost.test.mjs) · [usability-fixes](test/usability-fixes.test.mjs) | 20 | Frozen B7 repair-utility, session cost forecast, Chinese & budget routing fixes |
| [aa-live-recommender](test/aa-live-recommender.test.mjs) · [mcp-live-recommender](test/mcp-live-recommender.test.mjs) · [auto-proxy](test/auto-proxy.test.mjs) | 28 | Dual-channel AA 5-dim scoring, session-gated MCP, platform pool & one-model-per-session `auto-proxy` |

All 159 tests pass (`node --test`), including a 320-file Git fixture. The timing test requires p99 below 60 ms for each of two 50-request routing runs, including a prewarmed run.

### v2.4.0 Highlights: Grok-Auto Proxy, 5-Dimension Live AA & Local INT8 ONNX

- **Platform-Scoped `auto-proxy` ([lib/auto-proxy.mjs](lib/auto-proxy.mjs) · [lib/platform-pool.mjs](lib/platform-pool.mjs))**: Local loopback proxy (`node router.mjs auto-proxy --upstream <url> --client codex --allowed-models ...`) supporting OpenAI Responses, OpenAI Chat, and Anthropic Messages APIs. Turn 1 selects and **pins one model** inside the host platform's available model pool; follow-up turns in the same session keep that model locked (protecting prompt prefix cache) and **dynamically adapt only reasoning effort** (`low` / `medium` / `high` / `xhigh` / `max`).
- **5-Dimension Live Artificial Analysis + Local INT8 ONNX ([lib/aa-client.mjs](lib/aa-client.mjs) · [lib/joint-recommender.mjs](lib/joint-recommender.mjs) · [neural/](neural/))**: Evaluates candidates across `specs`, `intelligence`, `performance`, `economics`, and `safetyReliability` with safety-critical floors, dual-channel AA sync (`sync-aa` / `serve`), and an optional local CPU INT8 ONNX Cross-Attention scorer (`neural/train_colab_a100.py` + `neural/infer_server.py`; weights are not committed to Git and verify against SHA-256 digests in [router-5dim-neural.v1.json](neural/artifacts/router-5dim-neural.v1.json)).
- **Session-Gated Live MCP Tools ([lib/mcp-live-session.mjs](lib/mcp-live-session.mjs))**: `live_recommender_session`, `recommend_models_live`, and `sync_aa_models` stay **OFF by default** and fail closed until explicitly enabled per session with `confirmUserRequest: true`, with automatic host-platform model scoping and optional `lockModelPerSession: true`.

### Privacy and local state

Routing, inspection, feedback and offline replay make no model requests. [Client inspection](lib/clients.mjs) reads local config files to extract selected fields. CLI masks paths as `[local]` and previews use `<router>`. Installed entries contain resolved paths. Backups copy whole files and can include credentials. Keep configs, logs, pins, guard files and backups out of Git. Use non-sensitive identifiers.

[Logs](lib/feedback.mjs) store route metadata, outcomes and metric provenance. Raw prompts, goals and materials stay out. Radar returns aggregates. The host controls where it sends Hook and MCP results. The [proxy](lib/lock-proxy.mjs) explicitly forwards bodies and headers, including authorization, to the configured upstream. Use a trusted endpoint.

### Known limitations

- Nested negation and unmarked source material can confuse classification. Supply a separate goal.
- Catalog prices, speeds and capabilities are snapshots. The router cannot verify quota or reconcile bills.
- A pin needs a cooperating host and a stable ID. Restarting the MCP process drops its pins. Providers control cache reuse.
- Git can exceed its scan budget. The proxy buffers requests and passes through unsupported payloads.

### Uninstall

1. Restore the client’s original base URL and stop the proxy with Ctrl+C. If you changed Codex defaults, check the backup **before** another config write. Restore it only if it contains the intended settings.
2. Preview removal in the original scope. Remove `--dry-run` after checking the targets. Omit `--clients` to remove all registrations in that scope. Repeat for each project root.

```bash
node router.mjs disconnect --clients codex,antigravity --dry-run
node scripts/register-mcp.mjs --uninstall --scope project --project-dir . --dry-run
node router.mjs clients --json
```

3. Remove only the Hook and Skill you added. Reload clients and check `registered: false` in each scope. [Disconnect](lib/clients.mjs) leaves the checkout, backups and local state intact. Archive or remove those separately if no longer needed.

### License

[MIT](LICENSE) · Copyright (c) 2026 klau65774-droid
