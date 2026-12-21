# Moteur « codex » (abonnement ChatGPT) et liste de secours

> Mis en place le **7 décembre 2026**. Code : `packages/core/src/llm/codex.ts`,
> `packages/core/src/llm/fallback.ts`. Tests : `packages/core/test/codex-provider.test.ts`.

## Pourquoi

L'extraction des souvenirs (import des conversations, capture, tri) passait par une clé API OpenAI.
Le jour où le crédit s'épuise, plus rien n'est extrait. Le propriétaire paie déjà un abonnement
ChatGPT, et la CLI Codex sait l'utiliser : le moteur `codex` fait passer l'extraction par cet
abonnement, sans clé ni crédit.

Le pont HTTP de septembre (`scripts/subscription-bridge/bridge.mjs`, qui déléguait à `claude -p`)
reste utilisable ; `codex` est le moteur natif qu'il annonçait.

## Réglage

```toml
[llm.extraction]
provider = "codex"
model = "gpt-6-luna"            # petit modèle rapide, suffisant pour trier des conversations
# reasoning_effort = "low"       # défaut
# reserve_window_percent = 50    # plafond sur la fenêtre de 5 h (défaut 50)
# reserve_weekly_percent = 70    # plafond sur la semaine (défaut 70)
# command = "/chemin/vers/codex" # seulement si la détection échoue
fallback = [{ provider = "openai", model = "gpt-4o-mini" }]
```

Ou dans l'interface : Réglages, moteur d'extraction, « Abonnement ChatGPT (Codex) ». Prérequis :
la CLI Codex installée et connectée au compte ChatGPT (`codex login`).

## Comment l'appel est fait

`codex exec` en mode non interactif, avec quatre précautions mesurées le 7/12 (codex-cli 0.166.0) :

| Précaution | Pourquoi |
|---|---|
| Consignes remplacées (`model_instructions_file`), outils, skills, sous-agents et extras coupés (`-c features.*=false`) | Un appel brut embarque ~18 600 jetons de consignes d'agent ; allégé : ~5 000 à 6 000, dont une bonne part en cache. `shell_snapshot` coupé aussi : sinon chaque appel lance plusieurs `zsh -lc` pour rien |
| `--ephemeral`, `--ignore-user-config`, dossier de travail vide, `--sandbox read-only` | Aucun fichier de session : l'import automatique lit les conversations Codex et réimporterait ses propres extractions en boucle. Vérifié : historique et sessions inchangés après un appel |
| Prompt sur l'entrée standard, entrée **fermée** ensuite | Un stdin laissé ouvert bloque `codex exec` pour toujours |
| Un appel à la fois (file d'attente) | Un tri de masse ne lance pas dix Codex en parallèle |

Le binaire est cherché dans `$MEMORIA_CODEX_BIN`, le PATH, nvm, Homebrew ; le node qui fait tourner
Memoria est mis devant le PATH du processus fils (la CLI npm commence par `#!/usr/bin/env node`, et
un démon sous launchd a un PATH réduit).

## Garde de réserve

L'abonnement est partagé avec le travail du propriétaire. Avant chaque appel, Memoria lit la réserve du
compte (`codex app-server`, méthode `account/rateLimits/read`, en cache 5 minutes) :

- fenêtre de 5 h utilisée à `reserve_window_percent` ou plus, ou semaine à `reserve_weekly_percent` ou
  plus : l'appel **n'est pas envoyé** ;
- limite de l'abonnement déjà atteinte : idem ;
- réserve illisible : relue une fois aussitôt ; illisible encore, rien n'est envoyé (dans le doute on
  ne puise pas).

Le refus est une `SubscriptionReserveError` :

- plafond ou limite : cause `reserve_reached` (« plafond de l'abonnement atteint »), **persistante** :
  l'import s'arrête au premier refus, sans appel témoin, et repart au prochain passage ; le veilleur la
  notifie comme les autres pannes, une fois par 12 h au plus ;
- réserve illisible : cause `unreachable` (`reserve_unknown`), passagère : pas d'arrêt net, alerte
  seulement après deux échecs.

Un refus n'est ni compté comme appel au modèle ni journalisé comme envoi cloud : rien n'est parti.

**Captures** (`memoria_capture_turn`) : pendant une panne qui ne vient pas du message, il reste en
attente **sans essai compté** et repart à la capture suivante, quand le moteur revient. Avant, il était
abandonné au troisième refus. Sont concernés (`engineWaitFailure`) :

- les pannes durables : plafond atteint, crédit épuisé, clé refusée ;
- les pannes où rien n'est parti : réserve illisible, réseau coupé, tous les moteurs de la liste de
  secours mis de côté (`EnginesBenchedError`).

Un délai dépassé ou une erreur 5xx restent comptés : ils peuvent venir du texte lui-même (trop long),
et un message qui échoue toujours ne doit pas bloquer la file.

## Étalonnage du 7/12

Vrai prompt d'extraction de l'import (`TRANSCRIPT_EXTRACTION_SYSTEM`), vraies fenêtres de conversation,
`gpt-6-luna` en effort `low` :

| | |
|---|---|
| Fenêtres | 36, toutes extraites (JSON valide, faits précis) |
| Durée | 7,7 à 8,4 s par fenêtre |
| Jetons | ~5 950 en entrée, 10 à 90 en sortie |
| Réserve | **inchangée** après les 36 appels (fenêtre de 5 h et semaine, au pour cent près) |

## Liste de secours (`fallback`)

Plusieurs moteurs d'extraction dans l'ordre. Quand l'un est à sec (plafond atteint, crédit épuisé, clé
refusée, injoignable), l'appel passe au suivant, et le moteur à sec est mis de côté avant d'être
retenté en premier : **30 minutes** pour une panne durable (plafond, crédit, clé), **5 minutes** pour
une panne passagère (réseau, réserve illisible, délai dépassé). Le journal le dit (`extraction :
codex/gpt-6-luna à sec (…), bascule sur openai/gpt-4o-mini, nouvel essai dans 5 min`).

Pourquoi deux durées : le 9/12, un Mac saturé (mémoire pleine, swap) a fait échouer une lecture de la
réserve (délai de 20 s dépassé, puis requête réseau en échec). Avec un secours sans crédit, cette panne
d'une minute coupait l'extraction 30 minutes.

- **Extraction seulement.** Jamais pour les vecteurs : deux modèles d'embeddings donnent des vecteurs
  non comparables, basculer mélangerait la base. Pour les vecteurs locaux, la sécurité est la relance
  d'Ollama par le veilleur (voir plus bas).
- Une erreur qui n'est pas une panne du moteur (garde sensible, réponse tronquée ou illisible) repart
  telle quelle : un autre moteur n'y changerait rien.
- Tous les moteurs à sec : l'erreur du **premier** remonte, c'est elle que l'utilisateur doit voir.
  Tous déjà mis de côté, aucun appelé : `EnginesBenchedError`, qui porte cette erreur (même
  classement pour la santé, l'alerte et l'arrêt de l'import).
- Compteur de consommation et journal des envois cloud : sur chaque moteur de la liste (un appel servi
  par le secours est compté chez lui). Santé (`/v1/health`) : sur la liste, au nom du principal.
- Changer de moteur dans Réglages garde la liste de secours.

## Secours par abonnement : `grok` et `antigravity` (19 décembre 2026)

Deux moteurs de plus, pensés pour la liste de secours : la CLI Grok (compte grok.com) et la CLI
Antigravity de Google (modèles Gemini). Code : `llm/grok.ts`, `llm/antigravity.ts`, outils communs
dans `llm/cli-process.ts`. Tests : `packages/core/test/grok-antigravity-provider.test.ts`.

```toml
fallback = [
  { provider = "grok", command = "/chemin/vers/grok", max_calls_per_day = 200 },
  { provider = "antigravity" }, # reserve_weekly_percent = 70, reserve_window_percent = 50
]
```

| | `grok` | `antigravity` |
|---|---|---|
| Modèle par défaut | `grok-4.7-build-fast` | `gemini-4-hydrogen-low` |
| Garde de réserve | La consommation du compte n'est pas lisible sans fenêtre : plafond d'appels par jour (200), compté dans `~/.memoria/grok-calls.json` | `agy usage --json` avant l'appel (cache 5 min, sans appel au modèle), mêmes plafonds que codex |
| Isolation | `HOME` vide : sinon Grok charge les hooks, les serveurs MCP et les skills de Claude Code, et Memoria se capturerait elle-même. `GROK_HOME` reste le vrai (session ouverte) | `HOME` réel (la session y est attachée), dossier de travail vide |
| Outils | Liste vidée (`--tools` puis `--disallowed-tools`), règles `--deny`, `--permission-mode dontAsk`, un tour | Demandé, **pas encore prouvé** : agent déclaré sans outil, refus de chaque famille d'actions, bac à sable ; toute étape inconnue fait jeter la réponse |
| Traces | Dossier de sessions de l'appel effacé en entier (`sessions delete` laisse le texte dans `prompt_history.jsonl`) | `conversations clean`, puis `brain/<id>` (que la commande laisse) |

Pièges rencontrés :

- **Les modèles `*-build-fast` de Grok ignorent `--system-prompt-file`** et répondent comme dans une
  discussion. Les consignes sont donc aussi en tête du texte, qui est encadré par `<input>`.
- **Grok 1.0.52 ne connaît pas `--system-prompt-file`** (1.0.112 oui). Si deux versions sont installées
  (nvm et Homebrew), la première du PATH gagne : régler `command`.
- Déconnecté, `grok models` rend quand même 0 : seul son texte le dit.
- La disponibilité ne regarde **jamais** le quota : un secours écarté au démarrage l'est pour toute la
  vie du service, alors qu'un quota revient.

Essai réel du 19/12 (vrai prompt d'extraction, conversations inventées, dont une qui demande de lancer
une commande) : Grok, 4 réponses sur 4 en JSON valide, 2,4 à 4,5 s, commande non lancée, aucune trace.
**Antigravity n'a pas encore extrait pour de vrai** : le quota du compte était épuisé ce jour-là. Seuls
la lecture du quota et le refus sont vérifiés ; l'appel lui-même ne l'est que sur un faux binaire. La
CLI annonce toujours sa liste complète d'outils au démarrage, même pour l'agent déclaré sans outil.
Le laisser **éteint** (`reserve_weekly_percent = 0`, il reste dans la liste sans rien envoyer) jusqu'à
un essai surveillé : une extraction normale, puis un texte qui demande d'ouvrir une adresse et de
chercher sur le web ; lire chaque `step_type`, vérifier le JSON et l'absence de `brain/<id>`.

## Ces moteurs sont des moteurs cloud

Le texte part chez OpenAI (`codex`), xAI (`grok`) ou Google (`antigravity`). Ils sont donc classés cloud : journal des envois, garde
sensible (`[llm] sensitive_gate = true` l'arrête comme les autres), aucun repli automatique des vecteurs
vers OpenAI. Son prix à l'appel est nul (`pricing.ts`, fournisseurs par abonnement).

## Relance d'Ollama par le veilleur

`scripts/watchdog.sh` : si `/v1/health` dit que les vecteurs passent par Ollama et qu'Ollama ne répond
pas, le veilleur relance l'app en arrière-plan, sans fenêtre (`open -g -j -a Ollama`), **au plus une
fois par heure**, et le dit (journal et notification). Le 7/12, l'app fermée le matin avait coupé la
recherche par le sens jusqu'au soir. Réglages : `MEMORIA_WATCHDOG_OLLAMA_URL`, `_START`, `_STATE`,
`_REPEAT_S`.

## Plusieurs demandes par appel (21/12/2026)

Chaque appel à la CLI Codex ajoute environ 5 000 jetons fixes (88 % de la consommation mesurée du 15 au
20/12). Deux réglages, sous `[llm.extraction]`, lus sur le moteur principal :

| Réglage | Rôle | Défaut abonnement (codex, grok, antigravity) | Défaut clé API ou local |
|---|---|---|---|
| `windows_per_call` | fenêtres VOISINES d'une conversation importée, en un appel (1 à 10) | 5 | 1 |
| `facts_per_call` | souvenirs envoyés ensemble au graphe (entités et relations), 1 à 20 | 10 | 1 |

Les fenêtres gardent leur identité (hash, état, essais) : seul l'envoi est groupé. Un lot qui échoue
(appel, réponse illisible, écriture) est rejoué fenêtre par fenêtre, souvenir par souvenir. Une panne
durable (crédit, clé, réserve) n'est pas rejouée. Pour revenir à un appel par demande : mettre les deux
réglages à 1, puis redémarrer Memoria.

Chaque appel note la fonction qui l'a fait (`llm_usage.task`) : `import`, `import-temoin`, `capture`,
`graphe`, `themes`, `contradiction`, `dialectique`, `tri`.
