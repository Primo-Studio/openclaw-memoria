# Agents Memoria sur le réseau Azur — carte de récupération

> ⚠️ **Snapshot juin 2026** (compteurs de transcripts, commandes `connect`). État courant : `STATUS.md`, `JOURNAL-2026-08-27.md`.
> La connexion passe aujourd'hui par `memoria pair <type>` ou le bouton « Connecter » de l'écran Agents (`agents_connect`) —
> `memoria connect` / `disconnect` n'existent pas dans la CLI.

> Memoria est multi-instances : chaque agent IA sur chaque poste = une « personne »
> numérique avec SA mémoire privée. Cette page recense les mémoires à récupérer/connecter.
> Source : Rémi, 2026-06-10.

## Principe (rappel)

- **Chaque agent est unique** : personnalité, workflows, mémoire privée propre. Tout n'est **pas**
  partagé entre agents.
- Le **partage** passe par les scopes `user` (faits sur l'utilisateur Rémi) et `org`/`company`
  (faits d'entreprise communs). C'est **l'utilisateur qui décide** quoi remonter au partagé.
- Donc : on rapatrie chaque mémoire dans la **mémoire privée de SON agent**, puis Rémi choisit
  ce qui devient partagé (ex. « je suis Remi Exemple », préférences perso → scope `user`).

## Inventaire des agents

| Agent | Type | Machine | Mémoire | État |
|---|---|---|---|---|
| **Merlin** | OpenClaw | **Mac Studio** (adresse du réseau local, compte macOS du poste) | `~/.openclaw/workspace/memory/memoria.db` (33 Mo, 3573 faits) | ✅ **Rapatriée + adoptée** dans la mémoire privée Merlin (instance `<id-instance>`), 1917 embeddings réindexés |
| **Capella** | OpenClaw | **Mac mini** (⚠️ NE PAS confondre avec Merlin) | à localiser (`~/.openclaw/workspace/memory/memoria.db` probable) | ⚪ à récupérer |
| Claude Code | claude-code | ce MacBook (instance `<id-instance>`) | transcripts `~/.claude/projects/*/*.jsonl` (122 fichiers en juin) | ✅ **connecté MCP** (✔) ; transcripts **importés** (bulk 06/06, 1 355 fichiers le 25/08, 1 523 le 27/08, auto-import toutes les 6 h → Revue) |
| Codex | codex | ce MacBook (instance `<id-instance>`) | `~/.codex/sessions/**/rollout-*.jsonl` (37 en juin) + `history.jsonl` | ✅ **connecté MCP** (config.toml auto), transcripts **importés** (bulk 06/06 + auto-import) |
| Capella | OpenClaw | Mac mini | à localiser | ⚪ à récupérer (pas pour le moment — décision Rémi) |

**Connexion / déconnexion (simplifiées 2026-06-10)** : `node <repo>/packages/mcp/dist/bin.js connect --code XXXX`
fait TOUT (pairing + enregistrement MCP auto selon le type d'agent). `… disconnect [--instance <id>]`
retire l'enregistrement + révoque + nettoie. La commande exacte est affichée par `memoria pair <type>`
et par l'UI web (écran Agents).

**Note partage (Rémi 2026-06-10)** : Claude Code et Codex ont déjà, dans leurs transcripts, des faits
sur Rémi / sa structure / ses clients — **à partager** (scope `user`/`org`) car ils bossent pour lui.
Après import (quarantaine), utiliser `suggestIdentityFacts` + `shareFacts` pour remonter ces faits au
partagé, sur décision de Rémi.

## Procédure de récupération (validée sur Merlin)

1. Trouver la machine sur le réseau (`ping <nom>.local` ou IP) — SSH avec le compte macOS du poste (identifiants détenus par le propriétaire, jamais écrits ici).
2. Localiser la vraie DB : `find ~ -maxdepth 6 -iname "memoria*.db"` puis vérifier
   `sqlite3 <db> "SELECT COUNT(*) FROM facts"` (la vraie a des milliers de faits + tables
   observations/procedures ; ignorer les `*-backup-*.db`, `cortex.db`, `memory.db` vide).
3. Snapshot cohérent SANS toucher l'original : `sqlite3 <db> ".backup /tmp/<agent>-snapshot.db"`.
4. `scp` vers ce poste, vérifier le `shasum -a 256`.
5. `Memoria.init` → `pairAssistant({type:'openclaw', display_name:'<Agent>'})` →
   `importLegacyDb({legacyPath, memoria})` (backup auto + quarantaine + rollback) →
   `adoptLegacyInto(<instanceId>)` → réindexer les embeddings (Ollama nomic-embed-text 768d).
6. Vérifier le recall et le compteur de faits.

⚠️ **Une instance ≠ une autre** : Capella et Merlin sont deux agents OpenClaw distincts → deux instances
Memoria séparées, deux mémoires privées. Ne jamais fusionner sans décision explicite de Rémi.

## Partage à décider (plus tard, par Rémi)

Merlin a sauvegardé des faits **sur Rémi lui-même** (identité, préférences) qui ont vocation à être
partagés avec tous les agents via le scope `user` — ex. « le nom d'utilisateur de Remi Exemple est
azur_compte ». ✅ L'écran **Partage** existe (matrice + « Faits sur toi ») : 10 faits semés dans `user` le 24/08 ; depuis le
27/08 les agents (sauf bots OpenClaw) écrivent aussi directement dans `user`. Les faits spécifiques à Merlin (workflows,
auto-observations) restent privés.
