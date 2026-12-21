<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.png" />
    <img alt="Memoria" src="brand/logo-light.png" width="380" />
  </picture>
</p>

**Local, multi-agent memory for AI assistants.** Your agents (Claude Code, Codex, OpenClaw, …) each get their own private, persistent memory. What they learn *about you* is pooled in one shared space; everything else stays private unless you share it. 100% local storage, no telemetry, open source.

> *Human-machine memory is our memory. Local, ours, and it never starts from zero.*

**Status: public beta.** The default branch is **`memoria-v1`**, a ground-up rebuild of the former OpenClaw plugin (the old plugin is archived in [`legacy/`](legacy/) and on the `main` branch). See [`docs/v3/STATUS.md`](docs/v3/STATUS.md) for the measured state and [`docs/v3/TODO.md`](docs/v3/TODO.md) for what is left.

## Install (macOS)

One command in the Terminal. It needs [Node.js 20 or newer](https://nodejs.org) (22 LTS recommended) and Apple's free developer tools (the script asks macOS to install them if they are missing):

```sh
curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/stable/scripts/install-memoria.sh | sh
```

This installs the **stable** channel: the `stable` branch only moves when a version is released, so `memoria update` brings released versions only (release notes: [`CHANGELOG.md`](CHANGELOG.md)). To follow day-to-day development instead, use `memoria-v1` in the address and run `… | MEMORIA_BRANCH=memoria-v1 sh`.

The script checks the prerequisites, installs and builds Memoria, starts the local service as a **launchd** agent (starts at login, restarted if it stops) and opens the web interface. It talks in English, or in French on a French system. On a fast connection it takes **under a minute** (measured: 43 s on 20/12/2026), with **no native compilation**: `better-sqlite3` and `sqlite-vec` ship prebuilt binaries.

On Linux the same script works, but there is no automatic start yet: run `memoria start` after a reboot.

### First launch

The web interface opens on a short setup:

1. **Pick the engine that turns conversations into memories.**
   - **ChatGPT subscription** (recommended if you have ChatGPT Plus or Pro): Memoria uses OpenAI's [Codex CLI](https://github.com/openai/codex) signed in to your ChatGPT account. No API key, no credits to buy. By default, Memoria stops on its own at half of your 5-hour allowance and at 70% of your weekly one, so the rest stays yours (adjustable in `config.toml`).
   - **An API key**: OpenAI, Anthropic or OpenRouter (pay per use, the cost is shown in Settings).
   - **100% local**: Ollama or LM Studio (free, needs a powerful machine; the setup checks yours and can install the model in one click).
2. **Pick the engine for search by meaning**: Ollama (free, local) or an OpenAI key. A ChatGPT subscription does not cover this part.
3. **Connect your agents.** Memoria detects Claude Code, Codex and OpenClaw on your machine and connects them in one click (or paste a pairing code in a remote agent's chat: `memoria pair claude-code`).
4. Optionally **import what they already know**: past conversations go through Review, a legacy OpenClaw memory is adopted as is.

Without an engine, Memoria records conversations but extracts **no memories**: the Dashboard shows a red banner and `memoria doctor` says so.

### Everyday commands

- `memoria ui` (or just `memoria`): open the interface.
- `memoria doctor`: health report (storage, engines, extraction queue, 24 h activity, data sent to the cloud, cost).
- `memoria update`: update (along the channel the install follows) and restart.
- `memoria --version`: the installed version.
- `memoria owner set --name "…" --context "…"`: tell Memoria who you are (also in Sharing), so it can spot the memories about you. Nothing is hard-coded: without it, only generic words count.

### Where your data lives

Your memories are stored on your machine, in `~/.memoria/data` unless you say otherwise.

- **Choose the folder when you install:** put `MEMORIA_HOME` before `sh`:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/stable/scripts/install-memoria.sh | MEMORIA_HOME="/Volumes/MyDisk/memoria" sh
  ```

- **Move it later, whenever you want:** `memoria move --to /Volumes/MyDisk/memoria`. Memoria stops, moves everything, then starts again at the new location, including at the next login. Connected agents and the automatic import follow. To another disk, the old folder is removed only once the copy has been checked.
- Pick a disk that is always plugged in when you work. Synced folders (iCloud Drive, Dropbox) and network volumes are refused by `memoria move`: they can damage the databases. Avoid Desktop and Documents too if iCloud syncs them.

`memoria export` writes your memories to Markdown files. A one-click backup and restore, and a notice when a new version is out, are not there yet ([`docs/v3/TODO.md`](docs/v3/TODO.md)).

📖 **Installing on another Mac and updating it afterwards:** [`docs/v3/INSTALLER-ET-METTRE-A-JOUR.md`](docs/v3/INSTALLER-ET-METTRE-A-JOUR.md) (in French: real prerequisites, measured timings, what to do when it goes wrong).

🌐 **Website:** [primo-studio.fr/app/memoria](https://primo-studio.fr/app/memoria) · 🐛 [Report a bug](https://github.com/Primo-Studio/openclaw-memoria/issues) · 📚 In-app **Docs** tab (5 languages)

---

## Why V3

The previous Memoria was an OpenClaw plugin, coupled to its host's hooks — and an OpenClaw update broke it. V3 fixes that at the root:

- **`@memoria/core`** — the engine. No host hooks, no network. Governed schema (users, organizations, clients, projects, scopes, policies), hybrid recall (FTS5 + sqlite-vec + entity graph) with hard client-isolation, hard-delete, neutral audit log, 24 cognitive layers.
- **`@memoria/daemon`** — a single local process owns the databases. Serialized writes, HTTP on `127.0.0.1` with token auth, singleton lock, `/v1/health` exposing pid / supervisor / built SHA.
- **`@memoria/mcp`** — one MCP server per agent (12 tools), relaying to the daemon. Connect any MCP-capable agent with one pasted command.
- **`@memoria/cli`** — `memoria ui | init | doctor | pair | import | export | forget | sync | …` (27 commands registered in `buildCli()`: 20 top-level plus `sync` × 7).
- **`@memoria/web`** — local web UI served by the daemon, built on Tailwind v4 + shadcn/ui (20 screens, 5 languages, no terminal needed): connect agents, browse memory and its map, review, share, pause, see what went to the cloud and what it cost.
- **`packages/adapter-openclaw`** — hosts become thin adapters (OpenClaw is just one of them).
- **`apps/desktop`** — `Memoria.app` (Tauri): menu-bar **M** icon (green = active, red = down, grey = starting), starts the daemon through launchd.

### Principles

1. **Local-first, absolutely.** Nothing leaves your machine except the AI engine you explicitly choose — and every cloud send is logged (Settings → *Data sent to the cloud*, `memoria doctor`).
2. **One memory per agent.** Each assistant instance is a digital person with private memory. What an agent learns *about you* can be declared into the shared `user` space, read by all your assistants (OpenClaw channel bots stay read-only); promoting a *private* memory to shared is always your click.
3. **Memoria governs, agents propose.** Schema, dedup, redaction, audit and deletion belong to Memoria. Capture modes: *Auto* (captured and declared facts active), *Review first* (everything waits for your validation), *Pause* (nothing is written).
4. **Secrets never enter memory.** Hard redaction gate before storage; values live in the macOS Keychain (or an AES-256-GCM vault), memory only keeps references — never in logs, replies, screen or network.
5. **Client isolation is non-negotiable.** The recall benchmark enforces a **0% cross-client leak rate** in CI.
6. **Free for users and for us.** No hosted infra, no telemetry, Apache-2.0.

## Development

```bash
npm install
npm run build     # tsc strict — 0 errors tolerated
npm test          # vitest — about 2,000 tests, includes the recall-quality benchmark
node scripts/boot-test.mjs
```

Node ≥ 20 (`package.json` engines). Native deps: `better-sqlite3`, `sqlite-vec`. The daemon serves the built `packages/*/dist`: after a rebuild, `memoria stop && memoria start` (or `memoria update`).

`packages/core/test/secrets.test.ts` needs the macOS Keychain of the logged-in session and fails under a throwaway `HOME`. `packages/daemon/test/lock-race.test.ts` races real processes against the built `dist/` (run `npm run build` first). `node scripts/verify-layers.mjs` checks the 24 cognitive layers end to end (24/24 on 2026-08-28); `npm run ui:preview` renders every screen with demo data and captures light/dark × desktop/mobile.

- Build & contribution docs: [`docs/v3/`](docs/v3/) — start with [`00-POINT-DE-REPRISE.md`](docs/v3/00-POINT-DE-REPRISE.md) (current state, open decisions, what to do next) — [`STATUS.md`](docs/v3/STATUS.md) (measured state), [`TODO.md`](docs/v3/TODO.md) (handoff, prioritised), [`INSTALLER-ET-METTRE-A-JOUR.md`](docs/v3/INSTALLER-ET-METTRE-A-JOUR.md) (install & update another Mac), [`JOURNAL-2026-08-28.md`](docs/v3/JOURNAL-2026-08-28.md) (latest session — UI rebuild), [`JOURNAL-2026-08-27.md`](docs/v3/JOURNAL-2026-08-27.md), [`DECISIONS-LOG.md`](docs/v3/DECISIONS-LOG.md), [`COUCHES-ETAT.md`](docs/v3/COUCHES-ETAT.md) (24 layers), [`INSTALLATION-RESEAU.md`](docs/v3/INSTALLATION-RESEAU.md) (multi-machine sync), [`SYNC-INTER-MACHINES.md`](docs/v3/SYNC-INTER-MACHINES.md), [`port-map.json`](docs/v3/port-map.json) (legacy port map), [`packages/web/UI-GUIDE.md`](packages/web/UI-GUIDE.md) (UI conventions).
- The frozen build spec lives in the project's dev dossier (`PLAN-Memoria-v3-2026-06-03.md`).

## License

Apache-2.0 © Primo-Studio
