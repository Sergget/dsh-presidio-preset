# dsh-presidio-pii

Unified DeepSeek Harness (DSH) bundle combining:

- **Agent Preset (`preset-presidio-pii`)**: narrow-surface PII protection mode (`read_redacted` / `write_raw` / `restore` / `ls`, plus runtime redaction guard and `presidio-pii` skill).
- **Runtime Guard (`dsh-presidio-pii/guard`)**: intercepts `tools/post-execute`, wraps write tools on `agent/created`, hides `read_image`, and restores placeholders on `agent/assistant-stream` (including `block-end` text blocks).
- **Safe FS Tools (`dsh-presidio-pii/fs`)**: `read_redacted`, `write_raw`, `restore`, `ls` backed by the bundled Node PII engine (`node_pii/`).
- **Host Settings API & Web UI (`dsh-presidio-pii`, `./client`)**: `/api/dsh-pii-guard/{terms,settings,preset}` routes and the `PII 防护` settings section.

## DSH 0.3.0 Compatibility

- **Manifest**: compatibility is declared at top-level `engines.dsh` (`^0.3.0-rc.5`) and `engines.node` (`^24.22.3 || >=26.13.1`), matching the DSH runtime.
- **Scoped tools**: `agent/created` resolves `write` / `edit` / `apply_patch` via `ctx.tools.get(name, agent)` so preset-scoped tools are found. `tools/post-execute` uses `exec.definition.output.presentationMeta` to decide canonical-value re-rendering.
- **Working directory**: FS tools resolve relative paths with `workingDirectory.ensure(agent, signal)` (the service is read optionally via `ctx.get('workingDirectory')`, with `exec.cwd` / `exec.host.cwd` fallbacks for non-agent calls).
- **Web routes**: all settings routes register with `auth: 'required'` and verify the handler's `peer.principal.kind === 'owner'` in addition to loopback and same-origin checks.
- **Assistant stream**: placeholders are restored in streaming text deltas and again on `block-end` text/reasoning blocks, matching the 0.3.0 frame protocol where the client replaces a block with `chunk.block`.
- **Preset**: includes `@deepseek-ai/dsh-tool-todo` alongside the narrow safe file surface; shell, raw FS, web, search, document, and plugin-manager tools remain excluded.

## Path Resolution

- Static package resources (`node_pii/`, `assets/`, `rule_libraries/`, `skills/`, `defaults/preset.json`) are resolved relative to the installed package via `import.meta.url`.
- Runtime user data (`sessions.db`, `hook_log.jsonl`, `guard-settings.json`, `user_terms_rules.json`, `preset.json`) defaults to `$DSH_HOME/data/presidio-pii` via `dshHomePath('data', 'presidio-pii')` (or `config.dataDir`, `config.repo`, `PII_GUARD_DATA_DIR`, `PII_GUARD_REPO`).
