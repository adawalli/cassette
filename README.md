# cassette

[![npm version](https://img.shields.io/npm/v/@cassette-meetings/cli)](https://www.npmjs.com/package/@cassette-meetings/cli)
[![Coverage](https://codecov.io/gh/adawalli/cassette/graph/badge.svg)](https://codecov.io/gh/adawalli/cassette)

<img src="scorecard.png" width="100%">

Cassette watches a directory for JSON and VTT transcripts and can [import meetings from Granola](#granola). It sends transcript content to your configured OpenAI-compatible endpoint and writes Markdown next to each input file.

## Flow

```mermaid
sequenceDiagram
    participant CLI as index.ts (CLI)
    participant Svc as service.ts
    participant Watcher as watcher.ts
    participant Granola as Granola API (optional)
    participant Queue as SerialQueue
    participant Proc as processor.ts
    participant Extract as extract.ts / vtt-extract.ts
    participant LLM as llm.ts (OpenAI)
    participant FS as Filesystem

    CLI->>CLI: parse args, load config
    CLI->>Svc: runService() or runBackfill()

    Note over Svc: Backfill phase
    Svc->>FS: scan root_dir for *.json and *.vtt
    FS-->>Svc: existing input files
    Svc->>Queue: enqueue each file

    Note over Svc: Watch phase (watch mode only)
    Svc->>Watcher: start fs.watch(root_dir)
    opt Granola configured
        Svc->>Granola: poll for owned notes and fetch transcript pages
        Svc->>FS: save complete .granola.json
        Svc->>Queue: enqueue once per note ID
    end
    Watcher-->>Svc: new/changed .json/.vtt detected
    Svc->>Queue: enqueue file (deduplicated)

    Note over Queue: Serial processing (one at a time)
    Queue->>Proc: processFile(path)
    Proc->>FS: skip if .md already exists
    Proc->>Proc: poll until file size+mtime stable
    Proc->>FS: read input file (JSON or VTT)
    FS-->>Proc: raw content
    Proc->>Extract: extract segments (JSONPath, VTT or Granola)
    Extract-->>Proc: "Speaker: text" lines
    loop for each step (single prompt or chained steps)
        Proc->>LLM: send input + step prompt
        LLM-->>Proc: output Markdown (with retries)
        Proc->>FS: write step output file (e.g. meeting.cleaned.md)
        Note over Proc: step output becomes next step's input
    end

    alt on file-specific failure
        Proc->>FS: move source to _failed/
        Proc->>FS: write .error.log
    else on LLM failure
        Proc-->>Svc: preserve source and pause processing until restart
    end
```

## Install

Requires Node.js 22 or later when running with Node.js.

Try it without installing:

```bash
npx @cassette-meetings/cli --help
bunx @cassette-meetings/cli --help
```

For regular use, install globally so `cassette` is available as a command:

```bash
bun add -g @cassette-meetings/cli   # recommended
# or, if you prefer npm:
npm install -g @cassette-meetings/cli
```

## Configure

Create config at:

- `$XDG_CONFIG_HOME/cassette/config.yaml`, or
- `~/.config/cassette/config.yaml`

Example:

```yaml
watch:
  root_dir: ~/Documents/meetings
  stable_window_ms: 3000

output:
  copy_to: ~/notes/meetings
  # copy_filename: "{{date}} {{title}}"  # optional template for copied filenames
  # stem_strip: "_[a-f0-9]{4,8}$"       # regex to clean unwanted suffixes from {{stem}}

# These settings apply to ordinary JSON files. Granola and VTT have their own parsers.
transcript:
  path: "$[*]" # MacWhisper exports a root-level array
  speaker_field: speaker
  text_field: text

prompt: |
  You are a meeting transcript editor. Clean up this raw transcript...
```

For a model that rejects the `temperature` request parameter, set `llm.temperature: null` (or `steps[].llm.temperature: null` for one step). Otherwise, temperature defaults to `0.1`.

Cassette accepts nonempty text with a normal finish reason (`stop`, `eos_token`, `end_turn` or `stop_sequence`). It rejects refusals, truncated output and unrecognized finish reasons. Some gateways omit the reason or return `null`. Cassette warns that it cannot verify completion in that case and rejects the text if reported usage reached the configured output limit. Direct OpenAI responses must include a finish reason.

Cassette writes each Markdown step atomically. An LLM failure preserves the source and completed steps. Watch mode pauses until restart. `--once` exits with an error. Malformed source files still follow the `failure:` settings.

When `copy_to` is set, processed files are copied to that directory. The optional `copy_filename` field controls the copied filename using template variables:

| Variable    | Description                                                |
| ----------- | ---------------------------------------------------------- |
| `{{date}}`  | Recording date in `YYYY-MM-DD` format                      |
| `{{stem}}`  | Filename without extension and leading date                |
| `{{title}}` | YAML front matter `title` field (falls back to `{{stem}}`) |

The `.md` extension is appended automatically. Do not include it in the template - `"{{date}} {{title}}"` produces `2026-03-20 Weekly Standup.md`. If the template already ends with `.md` it won't be doubled.

Without `copy_filename`, files are named `{{date}} {{stem}}.md` by default.

### Cleaning up `{{stem}}`

Some transcript tools append uniqueness hashes to filenames (e.g. `weekly-standup_36f1f8.vtt`). The `stem_strip` option removes unwanted patterns from the stem using regex before it's used in templates or default naming.

```yaml
output:
  stem_strip: "_[a-f0-9]{4,8}$"
```

This turns `weekly-standup_36f1f8` into `weekly-standup`. You can also pass an array of patterns - they're applied in order:

```yaml
output:
  stem_strip:
    - "_[a-f0-9]{4,8}$"
    - "-copy$"
```

Patterns are applied after the leading/trailing date is removed from the stem, so they don't need to account for the date portion. If stripping removes the entire stem, the original value is kept as a safety net.

For `{{title}}` to resolve, the final step's output must contain a YAML front matter block with a `title` field. If the title is missing, empty, or the front matter is malformed, `{{title}}` falls back to `{{stem}}`.

### Prompt chaining

You can chain multiple LLM calls with `steps:` instead of a single `prompt:`. Each step's output becomes the next step's input, and each step writes its own output file.

```yaml
steps:
  - name: clean
    suffix: ".cleaned.md"
    # chunk_chars: 12000  # optional for long transcripts
    prompt: |
      You are a transcript editor. Clean up this raw transcript...

  - name: summarize
    suffix: ".summary.md"
    prompt: |
      Summarize the cleaned transcript below...
```

Given `meeting-2024-01-15.json` (or `meeting-2024-01-15.vtt`), this produces:

- `meeting-2024-01-15.cleaned.md` - output of the clean step
- `meeting-2024-01-15.summary.md` - output of the summarize step (input: cleaned transcript)

Each step accepts:

- `name` (required) - identifies the step in logs and error reports
- `prompt` (required) - the prompt sent to the LLM along with the current input
- `suffix` (optional) - output filename suffix; defaults to `output.markdown_suffix`
- `llm` (optional) - overrides only the specified fields from the top-level `llm:` block
- `chunk_chars` (optional) - enable cleanup by turn and limit the source characters in each request, first step only
- `notify` (optional) - also fire the `on_complete` hook for this step's output

You must use either `prompt:` or `steps:`, not both. Each step must produce a distinct output file, so no two steps may share a suffix (and a step using `.md` collides with the default suffix).

### Long transcripts and output limits

If cleanup hits `finish_reason=length`, use `--debug` to compare completion tokens with `llm.max_tokens`. Cassette sends that budget as `max_completion_tokens` to [OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) and as `max_tokens` to other endpoints. The log also shows prompt and reasoning tokens. Missing counts show as `unknown`.

Reasoning can use part of the output budget. On a model that supports disabling it, set `reasoning_effort: none` under `llm:` globally or on a step. Cassette omits this parameter by default. A step can set `reasoning_effort: null` to clear an inherited setting.

For JSON, VTT and Granola, try `chunk_chars: 12000` on the first step in the example above. Use this only for transcript cleanup with a model that supports `response_format: json_schema`. On [OpenRouter](https://openrouter.ai/docs/guides/features/structured-outputs), Cassette requests providers that support all cleanup parameters. Leave meeting-wide metadata and summaries to the next step.

- With `chunk_chars` set, Cassette keeps the original speaker labels and sends numbered dialogue to the cleanup model. This also applies to meetings that fit in one request. The cleanup prompt controls wording. Cassette controls turn order, labels and Markdown formatting.
- Cassette splits long transcripts at turn boundaries. Each fragment of an oversized turn gets its own ID and retains the original speaker. The limit counts UTF-16 code units in the rendered source, including labels and line breaks. The prompt, recording date and JSON formatting add request overhead.
- The model must return one nonempty text per ID in order. A missing, duplicate, reordered or unexpected ID stops processing before Cassette saves the cleanup or starts the summary. Restarting retries that step from the beginning.
- Cassette cleans parts in sequence and writes one Markdown file with a single `date` header after every part succeeds. Without `chunk_chars`, Cassette uses the original prompt and output format.
- The summary step receives the complete cleaned transcript once. It still needs enough model context for the full input.

Upgrading does not regenerate existing Markdown. If you suspect an earlier output was cut short, check its last lines against the source. Reprocess the affected source in an isolated directory with intake, copies and hooks disabled, then verify both the transcript and summary.

### Granola

With a [Granola personal API key](https://docs.granola.ai/help-center/sharing/integrations/granola-api), Cassette can import meeting transcripts automatically.

1. In Granola, open **Settings → Connectors → Personal API keys**. Create a key with **Personal notes** access. Supply it to the Cassette process as `GRANOLA_API_KEY`. Keep the value out of the config file.
2. Add this optional block to your existing YAML. Set `owner_email` to the email on your Granola account.

   ```yaml
   granola:
     owner_email: you@example.com
     poll_interval_ms: 300000
   ```

3. Start `cassette` in watch mode. It checks at startup and every five minutes by default. Omit the block to disable imports. `cassette --once` does not contact Granola.

**Which meetings qualify.** The first sync covers the previous seven days. Later syncs catch up since the last successful check, even after a longer outage. Cassette checks the note owner before fetching transcripts. It skips notes shared by others. A note you own qualifies even if another person scheduled the meeting or you imported the transcript yourself.

Granola's [API](https://docs.granola.ai/api-reference/list-notes) lists notes only after it generates a summary. Cassette rechecks the list daily for late summaries. It checks dates on older notes because you can create a note before a meeting. Only qualifying transcripts go to your LLM. Meetings that never get a summary remain unavailable.

**Local files.** Cassette saves the complete transcript, speaker metadata and timestamps under `watch.root_dir`. Choose a directory suitable for private transcripts. The folder uses the Monday of the meeting week in local time. The date comes from the calendar start when available, otherwise from the note creation time. For example, a two-step workflow could write these files.

```text
2030/02-04/
  2030-02-08 Team Sync.granola.json
  2030-02-08 Team Sync.clean.md
  2030-02-08 Team Sync.summary.md
```

Cassette manages `.granola.json` files separately from ordinary file globs and JSONPath settings. It uses the note ID to distinguish filename collisions. The same serial queue, prompts, output copies and completion hooks apply to these imports. If a local recording arrives later with the same name, Cassette keeps its extension in the output name, such as `Team Sync.vtt.md`, to protect the imported Markdown.

**Recovery.** Cassette tracks progress by account, watch directory and note ID under `$XDG_STATE_HOME/cassette/granola` (default `~/.local/state/cassette/granola`). Preserve that state across restarts. A successful import stays complete even with `output.overwrite: true`. Later edits or resumed transcription do not update the saved transcript or Markdown.

Cassette skips malformed entries in a note listing and uses the note creation time if the scheduled start is invalid. A note with an empty or unavailable transcript is retried when it changes or during the daily scan. If processing a saved transcript fails because of a local file error, Cassette retries it from disk on the next poll. If Cassette cannot read its sync state, it pauses Granola imports and continues processing local files. Restore the state and restart Cassette to resume imports.

Output copies and shell hooks are best effort. A crash after the final Markdown write can interrupt either action. Cassette skips those actions on recovery to avoid repeating side effects.

Temporary API errors leave ordinary file processing available. If an LLM call fails, watch mode pauses intake. Fix the cause and restart Cassette to resume unfinished steps from the saved JSON.

### Intake

Point cassette at a download folder and it will move matching files into `root_dir` (under a `YYYY/MM-DD` week folder) before processing them:

```yaml
intake:
  source_dir: ~/Downloads
  include_glob: "**/*.vtt"
  exclude_glob: []
  delete_source: true # false copies instead of moving
```

### on_complete hook

Runs a shell command after each file finishes successfully:

```yaml
on_complete:
  command: 'terminal-notifier -title "Cassette" -message "Transcribed {{input}}"'
  timeout_ms: 10000
```

Variables: `{{input}}`, `{{output}}`, `{{root_dir}}`, plus `{{step_name}}` and `{{step_output}}` for per-step hooks fired by `notify: true`. A failing or timed-out hook is logged, never fatal.

Full example with all options: [config.example.yaml](config.example.yaml)

Generate starter config automatically:

```bash
cassette init
```

Force overwrite existing config:

```bash
cassette init --force
```

Set credentials:

```bash
cp .env.example .env
# then edit .env and fill in your key
```

If you run via Bun, it loads `.env` automatically. If you run via Node/npx, export the variable manually:

```bash
export OPENAI_API_KEY="..."
```

## Run

One-off backfill:

```bash
cassette --once
```

Long-running watch mode:

```bash
cassette
```

Custom config path:

```bash
cassette --config /path/to/config.yaml
```

Show help:

```bash
cassette --help
```

## macOS LaunchAgent

See [docs/launchagent.md](docs/launchagent.md).

## Capturing transcripts from Microsoft Teams

[`tampermonkey/teams-vtt-export.user.js`](tampermonkey/teams-vtt-export.user.js) is an optional
userscript that adds a VTT download button to Teams meeting recordings. Install it in Tampermonkey
and point `intake.source_dir` at your downloads folder. It is unsupported best-effort - Teams DOM
changes will break it.

## Contributing

See [DEVELOPER.md](DEVELOPER.md) for setup, development workflow, and publishing instructions.

## Dependency updates

Use the Bun version in `package.json` (minimum supported: 1.3.0). Bun 1.2
silently ignores the release cooldown. Use `bun run install:deps --frozen-lockfile`
for repository installs. This wrapper rejects older Bun before resolution.
The published CLI still supports Node and npm; it has no Bun preinstall hook.
Before `bun add` or `bun update`, run `bun run check:bun` in the same shell with
the same executable. Bare old `bun install` is unsafe: dependency lifecycle
scripts can run before a project preinstall check fails. Use the checked wrapper
and keep the pinned supported Bun on PATH.

[Renovate best practices](https://docs.renovatebot.com/presets-config/#configbest-practices)
provides curated groups, npm releases at least three days old, development
package pins, action/container digest pins, and weekly lockfile maintenance.
All merges are manual. Ordinary PRs are limited to three. Major updates need
approval in the Dependency Dashboard before Renovate creates the PR.

The cooldown is npm-specific. Renovate's inherited pin, replacement, bump,
rollback, lockfile update, and maintenance exceptions need review. Bun's
`minimumReleaseAge = 259200` checks new direct and transitive resolutions,
including maintenance. Existing versions in `bun.lock` are not rechecked.
Run `bun scripts/check-dependency-policy.mjs` to verify fresh resolutions
against a local registry; CI also runs the strict validator in a digest-pinned
Renovate 44.133.0 container.

Security alert PRs bypass Renovate's age delay, schedule, ordinary concurrency,
and major approval. They still require manual review and merge. This requires
GitHub dependency graph and vulnerability alerts. At this policy review, alerts
were disabled and the SBOM endpoint returned 404. Renovate activity is confirmed
by its Dependency Dashboard and open PRs; hosted app permissions are unverified.
Repository configuration cannot prove hosted global overrides. No settings were
changed.

For an urgent verified vulnerability, review the advisory, affected range,
exact fix version, registry artifact, and provenance. In a focused PR, scope a
Renovate exception to that package and exact version with `minimumReleaseAge:
"0 days"` after the inherited rules. If Bun blocks the fix, temporarily use
`minimumReleaseAgeExcludes` for that package and pin the reviewed fix exactly.
Bun exclusions apply to the whole package, so review all resolved occurrences.
Remove both exceptions promptly. Never bypass the cooldown to clear a backlog.
