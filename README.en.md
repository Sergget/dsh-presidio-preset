# Presidio PII Redactor for DeepSeek Harness

**English** | [简体中文](README.md)

A local, lightweight, reversible PII (Personally Identifiable Information) de-identification and restoration middleware designed for DeepSeek Harness (DSH). Inspired by Microsoft Presidio's modular architecture, this tool runs entirely offline on CPU with zero heavy ML dependencies (no spaCy/PyTorch, and no Python at all), using optimized regular expressions, checksum validations, and dictionary lookups.

The whole runtime is dependency-free ESM: eight engine modules plus wordlists and rule libraries under `packages/core/` (`@dsh-pii/core`), and the unified `plugins/dsh-presidio-pii/` bundle. Core and CLI need only Node ≥22.5 (for the built-in `node:sqlite`); the DSH 0.3.0 plugin requires Node `^24.22.3 || >=26.13.1` (matching the DSH runtime).

## Features

- **Multi-Entity Recognition**: Identifies Chinese names, ID cards (18-digit with checksum and legacy 15-digit), mobile and landline numbers, emails, unified social credit codes, bank cards (Luhn-checked; failing checksums are kept at lower confidence rather than dropped), passports, license plates, IP/MAC addresses, province/city/county-level administrative regions (`LOCATION`), organizations (`ORGANIZATION`), and job titles (`JOB_TITLE`). A roster-specific pass covers explicit name-list chains (rare surnames, compound surnames, three-character names containing function characters, and `(26)`-style student-number suffixes) without relaxing the general-name filters.
- **Guard Re-renders Tool Values**: for tools with `presentationMeta` (e.g. the current `read` card), the DSH post-execute guard replaces the canonical `value` so `render()` and `presentationMeta()` are recomputed from redacted data. The model context, session-log `meta`, and GUI card all receive placeholders rather than raw lines. Under DSH 0.3.0 the guard also detects tools via `exec.definition.output.presentationMeta`.
- **DSH 0.3.0 Runtime Alignment**: the manifest declares top-level `engines.dsh: ^0.3.0-rc.5`; safe FS tools resolve the session working directory via `workingDirectory.ensure(agent, signal)`; the write-side shadow resolves tools through `ctx.tools.get(name, agent)`; settings API routes set `auth: 'required'` and require the owner peer; the assistant-stream hook restores placeholders on `block-end` text blocks and handles block boundaries per the 0.3.0 protocol.
- **Four-Tool Safe File Surface**: the shell/direct-read surface is narrowed to four tools — `read_redacted` (the only read entry point, returns placeholders), `write_raw` (writes plaintext only, refuses text containing placeholders), `restore` (read-only display), and `ls` (file names only).
- **Custom Rules**: extend recognition with JSON regex templates — `PII_DSH_CUSTOM_RULES`, or `config.custom_rules_path` in the DSH preset. See [Custom Rules](#custom-rules).
- **Blocklist Settings Page**: `plugins/dsh-presidio-pii` adds a single "PII Protection" menu to DSH settings, where the blocklist and guard config are managed in separate areas of the same page. In the blocklist area, type a term or phrase, save, and it takes effect **within one second** — no restart. Terms are written to `user_terms_rules.json` in the data directory (`entity_type` `USER_TERM`, matched literally) and wired into the engine through `config.custom_rules_path`. The endpoint only accepts same-origin loopback requests (loopback + `Sec-Fetch-Site`/Origin proof) and, under 0.3.0, requires an authenticated owner peer, up to 500 terms of 200 characters each.
- **PII Guard Settings**: the same "PII Protection" menu also provides four P0/P1 controls — display restore mode (`full`/`mask`/`off`), fail-open on service errors (troubleshooting only), a shell guard master switch, and a shell command allowlist (RegExp, validated before save). Values are stored in `guard-settings.json` (gitignored, no PII) and take effect on the **next tool call** — no restart; a missing key falls back to the process-start environment value. The save endpoint requires a loopback same-origin request, a valid session cookie, and an owner peer, and rejects invalid regexes or display modes.
- **Variant Tolerant**: full-width digits and letters, separators inside numbers (`138 0013 8000`), line-broken IDs and names with inner spaces are normalized before matching, so non-standard formatting is still redacted — and restoration still maps back to the original text.
- **Boundary-Aware Filtering**: every match must sit on a word boundary, so mid-word fragments are rejected (`容要求` out of `内容要求`, `所有部` out of `所有部门`, `书馆` out of `图书馆`).
- **Reversible Anonymization**: Replaces sensitive data with collision-resistant Unicode placeholders (e.g., `⟦PII:ID_NUMBER:0001⟧`).
- **SQLite Session Registry**: Tracks session-specific mappings in a lightweight local SQLite database (`node:sqlite`) to guarantee 100% loss-less text restoration after the LLM responds.
- **Whitelist**: protect specific keywords — `PII_DSH_WHITELIST` pointing at a whitelist file, or `config.whitelist_path` in the data directory's `preset.json`. Any detected entity that overlaps a protected term is left untouched.

> **Retired capabilities**: the Python engine (`presidio_pii/`), the CLI (`presidio_pii.cli`), and jieba segmentation were all removed with the Node engine migration. `read_redacted` reads plain UTF-8 text only; convert Office binaries to text first. The historical implementation lives on the `master` branch and under `docs/archive/`.
>
> **Office format support is planned**: `.docx`/`.xlsx`/`.xls`/`.pptx` read/write will live in a
> separate document layer inside `@dsh-pii/core`, used by the CLI and GUI (the DSH plugin keeps
> plain-text interception only). See [docs/PLAN-productization.md](docs/PLAN-productization.md).

## Installation & Deployment

> **Secure default (fail-closed)**: when the redaction engine fails, the guard plugin **blocks the affected tool call by default** rather than passing raw text through — temporarily unavailable is preferable to leaking PII. The settings page's "Fail open (troubleshooting only)" switch lets raw text through on errors; it **significantly weakens protection** and should be turned off as soon as troubleshooting ends.

**Runtime requirement**: core and CLI need **Node ≥22.5** (built-in `node:sqlite`); the plugin for DSH 0.3.0 requires **Node `^24.22.3 || >=26.13.1`** (matching the DSH runtime). Check before installing:

```powershell
node --version   # DSH 0.3.0 requires ^24.22.3 or >=26.13.1
```

### One-shot install (recommended)

```powershell
# -Repo defaults to the script's directory, -DshHome defaults to $env:DSH_HOME
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME

# Preview actions without writing anything
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME -DryRun
```

The script verifies the Node version and unified bundle integrity (`node_pii/`, `assets/`, `rule_libraries/`, `defaults/`, `skills/`), detects and offers to clean legacy loose directories in `<DSH_HOME>`, then guides you through installing `plugins/dsh-presidio-pii/` via the official DSH bundle mechanism. After installing, confirm inside a **DSH session** (not plain PowerShell) that the plugin is enabled via `plugin_manager list_bundles`, then **fully restart DSH**.

> `bundle patch` is injected via `link` and does **not** write plugin entries into the profile patch file — not finding them by grepping profile config is expected. Use `plugin_manager list_bundles` to verify.

### Post-install verification

```powershell
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME
```

Checks Node engine syntax, unified-plugin integration tests, bundle enablement, conflicts and leftovers, and preset plugin resolvability. The `bundle enabled` item shows SKIP (with in-DSH verification guidance) when run in a shell without the `plugin_manager` command — this is not a failure.

### Network / git / SSL troubleshooting

If `git clone` fails on network or certificate errors:

1. Check proxy and CA chain: `git config --global http.sslVerify`; corporate networks may need `http.proxy` / `https.proxy` or a trusted CA certificate.
2. Download the **zip archive** instead: grab it from the Release page or an internal mirror, extract, then follow the one-shot install — the script does not depend on git.
3. No network is fine: the runtime has zero npm dependencies, so `npm install` is never needed.

### Manual install (without the script)

1. Replace the `__REPO__`/`__DSH_HOME__` placeholders in `.agent-presets/presidio-pii/bundle/cordis.patch.yml` manually.
2. In a DSH session, use `plugin_manager`'s `install_bundle` with `target` pointing at the absolute path of `plugins/dsh-presidio-pii/`, then restart DSH.

## Command line (CLI)

Use the CLI or GUI to process documents. The CLI supports batch and directory recursion:

```bash
# Install (from the repo root)
npm install
npm link packages/cli     # the `pii` command becomes available

# Redact: output lands next to the source as <name>-redacted/<original name>
pii redact payroll.xlsx resume.docx

# Batch: recurse a directory, or list several files
pii redact ./to-send
pii redact a.docx b.xlsx c.txt

# Write everything into one directory (keeps relative structure, -redacted suffix)
pii redact ./to-send -o ./out

# Overwrite in place: no copy produced (requires --force, irreversible)
pii redact payroll.xlsx --overwrite --force

# Restore: by default looks for .mapping.csv next to the output
pii restore ./out/payroll-redacted.xlsx

# Restore: point at a mapping elsewhere (file or directory)
pii restore model-output.txt --mapping ./out/.pii-mappings
pii restore model-output.txt --mapping ./some-run.csv

# Detect only, write nothing (handy for read-only formats)
pii scan contract.pdf
```

**Three output modes**:

| Mode | Command | Output location |
|---|---|---|
| Default (copy) | `pii redact a.txt` | `a-redacted/a.txt` |
| Separate dir | `pii redact a.txt -o ./out` | `./out/a-redacted.txt` |
| Overwrite | `pii redact a.txt --overwrite --force` | rewrites `a.txt` in place |

Overwrite writes to a temp file and atomically renames, so a mid-way failure never
leaves a half-written original; but it is **irreversible** — back up first. It is
mutually exclusive with `-o`.

### Mapping library: handling "redact → LLM → restore"

A common flow is to redact, hand the files to an LLM, then restore the model's output.
The model renames files, moves them, and may merge content into brand-new files — at
which point "look for the mapping next to the output" cannot work.

So every `redact` also writes a batch mapping library:

```
<output dir>/
└── .pii-mappings/
    ├── 2026-11-29T21-45-00.csv         # all mappings from this run (plaintext)
    └── 2026-11-29T21-45-00.index.json  # batch time, source↔output index
```

Restore resolves mappings from three sources, in priority order:

| Source | Command | When |
|---|---|---|
| Explicit | `--mapping <file or dir>` | Model output moved to a different tree |
| Sibling | automatic, `<output>.mapping.csv` | Ordinary single-file case |
| Ancestor | automatic, `.pii-mappings/` up to 5 levels up | Output kept near the run dir |

Multiple batches are merged when read — but see the warning below.

> ⚠️ **Do not point `--mapping` at a whole `.pii-mappings/` directory when restoring
> files from different runs.** Each run numbers its placeholders from `0001`, so the
> same placeholder can map to different originals across batches. When that happens the
> tool **skips the conflicting entries, leaves the placeholder in place, and prints the
> conflict details** — deliberately. Leaving a placeholder for you to check by hand is
> always better than guessing, because guessing means writing person A's name into
> person B's document. Point `--mapping` at the single `.csv` produced by *that* run
> instead; use the `.index.json` output names to identify which one.
>
> ⚠️ Mapping files contain the **original plaintext** and are equivalent to a
> decryption key. Send only the redacted output — never ship `.mapping.csv` or
> `.pii-mappings/` with it.

`--overwrite` also writes a batch mapping library (into `.pii-mappings/` next to the
original file), because overwritten files still change paths once a model touches them.

Supported formats:

| Type | Formats | Capability |
|---|---|---|
| Plain text | txt / md / csv / json / xml / html / eml | redact + restore |
| Office (writable) | docx / xlsx / pptx | redact + restore, **original formatting preserved** |
| Legacy Office | xls | redact + restore (**formulas are lost**, see below) |
| Read-only | pdf / doc | detect and report only, no write-back |
| RTF | rtf | redacted output is plain text (in-place editing would corrupt the format) |

> **Two `.xls` caveats**: SheetJS community edition does not write formulas, so formula
> cells keep only their computed value after redaction; and rewriting the whole workbook
> may alter styling. **Prefer `.xlsx` over `.xls`** — `.xlsx` is edited in place, so both
> formulas and formatting survive.

## Graphical interface (GUI)

An Electron desktop tool for users who don't write commands: drop files in, click once,
get a redacted copy.

```bash
npx electron packages/gui
```

> ⚠️ **Not yet verified**: the Electron binary failed to download on this machine
> (restricted outbound network). The business logic
> (`packages/gui/src/main/worker.mjs`) is isolated and covered by 25 tests, but window
> launch and packaging have not been exercised. See [`packages/gui/README.md`](packages/gui/README.md).

## Quick Start

Inside a DSH session, once the PII guard plugin is installed, no commands are needed — tool results are redacted automatically. Run the regression suites:

```bash
npm test    # 18 suites: engine equivalence / normalize / documents / CLI / GUI / plugin / mirror sync
```

Run one suite at a time:

```bash
node tests/node/engine-equivalence.mjs   # golden 57/57
node tests/doc/roundtrip.mjs             # 8 plain-text formats round-trip
node tests/doc/ooxml.mjs                 # docx/xlsx/pptx incl. run splitting
node tests/cli/integration.mjs           # CLI end-to-end
node tests/gui/worker.mjs                # GUI worker logic
node tests/js/plugin_unified.mjs         # plugin integration
```

## Custom Rules

Business identifiers outside the built-in entity set (employee IDs, member numbers,
order numbers) can be added without touching engine code. Use **JSON regex templates**:
`pattern`, `entity_type`, and optionally `score`, `priority`, `context_hint`,
`negative_hint`, `validator`.

```json
{
  "name": "order_no",
  "pattern": "ORD-\\d{10}",
  "entity_type": "ORDER_NO",
  "priority": 3
}
```

Rule sources resolve in order: the `PII_DSH_CUSTOM_RULES` environment variable, then
`config.custom_rules_path` from the data directory's `preset.json`. The built-in rule
libraries under `rule_libraries/*.json` are always loaded alongside user rules.

> **JSON rules only**: Python code rules (`.py` with `analyze()`) cannot be executed
> equivalently by the Node engine and are skipped with a `[custom_rules]` warning — if
> your rules file contains only `.py` entries, you effectively have no custom rules.

Custom rules match against the original text and get the same whitelist exemption,
overlap arbitration, and placeholder restoration as built-in recognizers.

`priority` (0-99, default 99) only decides equal-length overlap ownership — to make a
custom type win over a built-in type on the same span, give it a smaller number. Rule
files support hot reload: the engine checks the file signature (mtime + size) at most
once per second and swaps recognizers when the file changes; failures (deleted file,
corrupt JSON, all rules invalid) keep the last working set. Set `PII_DSH_RULES_RELOAD=0`
to disable automatic checks.

See [`.agent-presets/presidio-pii/README.md`](.agent-presets/presidio-pii/README.md#自定义识别规则)
for the complete field reference and the agent rule-authoring workflow.

## Architecture

- **`packages/core/` (`@dsh-pii/core`)**: the engine core, shared by all three frontends.
  - `src/engine.mjs`: core redact/restore pipeline plus priority-based overlap resolution.
  - `src/recognizers.mjs`: Chinese PII recognizers plus wordlist loading (`assets/`).
  - `src/db.mjs`: SQLite session mapping store (`node:sqlite`, reusing the existing schema).
  - `src/hooks.mjs`: session mapping, HMAC log fingerprints, and config loading.
  - `src/custom_rules.mjs`: JSON regex rule loading and hot reload.
  - `src/normalize.mjs`: NFKC normalization and in-number separator folding.
  - `src/journal.mjs`: JSONL audit log (metadata only, no original text).
  - `src/server.mjs`: stdio JSON-line protocol service (`redact` / `restore`).
  - `src/io.mjs`: mapping CSV and output-path computation (shared by CLI and GUI).
  - `src/documents/`: the document layer. `text.mjs` handles plain-text formats,
    `ooxml.mjs` handles docx/xlsx/pptx (unzip via fflate, replace XML text nodes in
    place, preserving the original formatting), and `readonly.mjs` handles
    pdf/doc/xls (detect only, no write-back).
  - `assets/`: wordlists (`surnames.txt`, `admin_areas.txt`, `titles.txt`).
  - `rule_libraries/`: built-in JSON rule libraries, loaded alongside user rules.
- **`packages/cli/` (`@dsh-pii/cli`)**: command line, `pii redact|restore|scan`.
  Supports directory recursion; `redact` writes a `.mapping.csv` next to the output
  as the restoration key.
- **`packages/gui/` (`@dsh-pii/gui`)**: Electron desktop tool with two tabs
  (redact / restore). Recognition and parsing are fully delegated to core; the
  renderer only does UI and always masks previews.
- **`node_pii/`**: compatibility shims, `export *` re-exporting from `packages/core/src/`.
  Kept so existing tests and plugin paths keep working; new code should import `@dsh-pii/core`.
- **`docs/PLAN-productization.md`**: productization plan (CLI / GUI / DSH + document layer).
- **`docs/NODE-ENGINE.md`**: authoritative Node engine documentation (contract, decisions, acceptance).
- **`docs/NER_ENGINE_PLAN.md`**: recognizer upgrade research (ONNX + Chinese BERT/CLUENER), not implemented.
- **`docs/RESEARCH-pii-protection.md`**: research overview (not implemented) — rule-library recognition layer × minimal tool surface.
- **`docs/SECURITY-NOTES.md`**: security boundaries and known risks. Required reading before deployment.
- **`.agent-presets/presidio-pii/`**: legacy historical directory for the DeepSeek Harness (DSH) agent preset:
  - `plugins/dsh-presidio-pii/cordis.patch.yml` (authoritative): the preset patch DSH 0.3.0 actually loads;
    plugin list, tool switches, and persona prefix all live here. **Change only this file**
    to alter preset behavior.
  - `bundle/cordis.patch.yml`, `agent.cordis.yml`, `preset.yml`, and `skills/presidio-pii/SKILL.md` here are kept
    for historical reference and older harnesses. DSH 0.3.0 does not read `agent.cordis.yml`.
    **Do not treat them as a config source** — edits there have no effect, a known maintenance trap.
  - `preset.json`: the live config source in the data directory. `entity_types`,
    `config.whitelist_path`, and `config.custom_rules_path` are read by `packages/core/src/hooks.mjs`,
    and the settings page writes it.
- **`plugins/dsh-presidio-pii/`**: the unified plugin bundle (Host + Client). Contains the guard
  (`tools/post-execute` interception), the four safe file tools (`lib/fs.mjs`), the blocklist and
  guard-config settings UI/API, and embedded copies of `node_pii/` and the `assets/` wordlists.
  **The plugin must be self-contained** (once installed into `<DSH_HOME>` it cannot reach the
  repo's `packages/core/`), so the embedded copies cannot be turned into shims.
  The in-repo copy and the DSH install location must be byte-identical; restart DSH fully after edits.

## Release & Gates

```powershell
# Full regression (Node engine + plugin layer + protocol)
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME

# Phase gates 1-3
node tools/check_phase1_gates.mjs

# Path drift check (no hardcoded author-machine paths)
pwsh -NoProfile -File tools/check_paths.ps1 -Repo .
```

Criteria, evidence, and open items are in [docs/RELEASE-GATE.md](docs/RELEASE-GATE.md);
release/rollback procedures are in [docs/RELEASE-RUNBOOK.md](docs/RELEASE-RUNBOOK.md).
Both still describe the Python-era wheel release chain; the criteria are being rewritten
for the single Node runtime.
