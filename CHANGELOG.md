# Journal des versions · Changelog

Les versions de Memoria, de la plus récente à la plus ancienne. Chaque entrée est en français, puis en
anglais. Les versions 3.x de l'ancien plugin OpenClaw sont dans [`legacy/CHANGELOG.md`](legacy/CHANGELOG.md).

Memoria releases, newest first. Each entry is in French, then in English. The 3.x releases of the
former OpenClaw plugin are in [`legacy/CHANGELOG.md`](legacy/CHANGELOG.md).

## 5.0.0 (AAAA-MM-JJ)

### Français

Memoria est une mémoire locale partagée par vos agents d'IA (Claude Code, Codex, OpenClaw, tout agent
MCP). Elle tourne sur votre machine : un service en arrière-plan, une interface web et un serveur MCP.
Cette version rassemble cinq mois de travail depuis la 4.0.0. Elle remplace aussi l'ancien plugin
OpenClaw (versions 3.x).

#### Installer

macOS, dans le Terminal (Node.js 20 ou plus, 22 LTS conseillé) :

```sh
curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/stable/scripts/install-memoria.sh | sh
```

L'installation prend environ une minute. Elle démarre le service, l'inscrit au démarrage de session et
ouvre l'interface. Au premier lancement, choisissez un moteur d'intelligence. Sans moteur, Memoria
enregistre les conversations mais n'en tire aucun souvenir.

L'installation suit désormais le canal **stable** : `memoria update` n'apporte que les versions
publiées. Pour suivre le développement au jour le jour, ajoutez `MEMORIA_BRANCH=memoria-v1` devant
`sh` dans la commande ci-dessus (et `memoria-v1` à la place de `stable` dans l'adresse).

#### Ce qui change pour vous

**Une interface refaite**
- Tous les écrans ont été refaits : mode clair et sombre selon le système, cinq langues (français,
  anglais, espagnol, portugais, allemand).
- Tableau de bord, carte des souvenirs, consommation en graphiques, et un écran « Ce que voit l'IA » qui
  montre ce qu'un agent reçoit vraiment au rappel.
- Un écran de maintenance pour corriger, fusionner ou oublier un souvenir.

**Des moteurs plus souples et plus sûrs**
- Extraction possible par un abonnement ChatGPT (CLI Codex), avec des moteurs de secours.
- Choix du moteur de vecteurs (local ou en ligne), gardé dans la configuration.
- Quand un moteur tombe en panne, Memoria le dit : le rappel et la capture se déclarent « dégradés », et
  l'agent reçoit une consigne claire.
- Consommation par modèle : jetons envoyés et reçus, coût estimé, moteurs locaux compris.
- `memoria doctor` signale l'absence de moteur d'intelligence ou de moteur de recherche par le sens.

**Votre vie privée**
- Par défaut, rien qui touche à la paie, à la santé ou à l'identité ne part vers un modèle.
- Le filtre sensible est rangé par catégories (paie, administratif, banque, identité, santé, accès…).
  Vous pouvez en autoriser pour vos propres agents, par exemple votre administratif
  (`[triage] sensitive_allow = ["admin"]`) : ces souvenirs restent dans la mémoire privée de l'agent et
  n'entrent jamais dans l'espace d'équipe.
- Les secrets sont masqués avant tout envoi : codes à usage unique, IBAN, numéros de carte, jetons
  d'accès.
- Un journal montre ce qui a quitté la machine.

**Vos données, où vous voulez**
- Choisissez leur dossier dès l'installation, avec `MEMORIA_HOME` devant `sh` :
  `curl … | MEMORIA_HOME="/Volumes/MonDisque/memoria" sh`.
- Changez-en quand vous voulez : `memoria move --to <dossier>`. Memoria s'arrête, déplace tout, puis
  repart au nouvel endroit, y compris à la prochaine ouverture de session. Les agents connectés et
  l'import automatique suivent. Avant, le démarrage automatique revenait sur l'ancien dossier, vide.
- Vers un autre disque, l'ancien dossier n'est retiré qu'une fois la copie vérifiée. Un dossier
  synchronisé (iCloud Drive, Dropbox) ou un volume réseau est refusé : il peut abîmer les données.

**Une mémoire plus fiable**
- Épingler un souvenir, lui donner une date d'expiration.
- Chaque souvenir rappelé indique pourquoi il remonte et s'il est contesté ou remplacé.
- Les agents peuvent dire quels souvenirs les ont aidés : le classement apprend de ces retours.
- Un rappel plus juste : un souvenir qui n'a qu'un mot en commun avec la question ne passe plus pour
  proche par le sens, et être souvent rappelé ne fait plus monter un souvenir (seuls les retours « utile »
  comptent). Mesuré sur 25 questions réelles : le bon souvenir arrive en tête 22 fois au lieu de 18, et
  la part de hors-sujet dans les trois premiers passe de 40 % à 13 %.
- Nouveaux outils pour les agents : `memoria_brief` (où en est un sujet), `memoria_correct`,
  `memoria_pin`, `memoria_set_expiry`, `memoria_feedback`, `memoria_capture_status`, `memoria_ideas`.

**Revue et tri**
- La file de revue se trie par genre, auteur et importance.
- Validation automatique au choix (`memoria triage auto-validate`) pour qui n'a pas le temps de tout
  relire, avec la liste des souvenirs validés pour pouvoir annuler.
- Suivi des dossiers (option, désactivée par défaut) : les états passagers restent visibles 60 jours au
  plus.

**Import**
- Import d'un export ChatGPT : `memoria import chatgpt`.
- Import des conversations passées d'un agent connecté.
- Import automatique toutes les 6 heures et surveillance du service, sur n'importe quel Mac :
  `sh ~/openclaw-memoria/scripts/install-launch-agents.sh` les met en place avec les chemins de votre
  machine (ajoutez `MEMORIA_AUTO_VALIDATE=1` devant pour la validation automatique après chaque import).

**Équipe et plusieurs machines**
- Un espace d'équipe, avec des garde-fous : rien de sensible, de secret ni de lié à un client n'y entre.
- La synchronisation entre machines ne transporte plus que cet espace d'équipe (voir « Changements
  incompatibles »).

**Installation et mise à jour**
- Un vrai numéro de version : `memoria --version`, l'interface et le service affichent 5.0.0 (ils
  affichaient tous 0.1.0).
- L'installateur suit le canal stable, installe exactement les dépendances testées (`npm ci`) et dit
  clairement si le canal demandé n'existe pas.
- Juste après l'installation, le service sait dire quelle révision il fait tourner.
- Relancer l'installateur sur une installation existante garde son canal, et refuse d'effacer des
  modifications ou des commits locaux.

**Rapidité et stabilité**
- Sur macOS, le service tourne avec la priorité d'une application au lieu d'être bridé comme un service
  de fond. Mesuré sur une copie de données réelles, pendant qu'un autre programme lisait le disque : un
  rappel à froid est passé d'environ 50 s à environ 1,2 s. C'est la cause probable des rappels de 25 à
  30 s observés, que le nouveau relevé permettra de confirmer.
- L'écran des récurrences s'affiche tout de suite : le calcul se fait après, borné, au plus toutes les
  6 heures (il pouvait figer le service deux minutes sur une grosse mémoire).
- Chaque rappel note le temps de processeur et les attentes, pour savoir si une lenteur vient du calcul,
  du disque ou d'un verrou.
- Le rappel ne cherche plus que dans les souvenirs rappelables : il est nettement plus rapide sur une
  grosse mémoire.
- Le service ne se fige plus pendant les gros travaux (carte, tri, réparation de l'index, imports).
- La mise à jour par le bouton de l'interface fonctionne aussi quand le service tourne en arrière-plan,
  et reprend une construction qui avait échoué.

#### Changements incompatibles : à lire avant de mettre à jour

1. **Synchronisation entre machines.** Par défaut, seul l'espace d'équipe voyage désormais. L'espace
   personnel et les souvenirs liés à un client ne sont plus jamais envoyés ni reçus, même si l'ancienne
   configuration les citait. Les espaces de projet et de sujet partagé ne voyagent plus que s'ils sont
   listés dans `[sync] scopes` du fichier de configuration. Le format de reprise de la synchro a aussi
   changé : **mettez à jour le hub et toutes les machines reliées le même jour.**
2. **Écriture dans l'espace d'équipe.** Un agent doit y être autorisé. Les agents OpenClaw n'y écrivent
   jamais.
3. **Catégorie renommée.** La catégorie « erreur » devient « error » dans les bases existantes,
   automatiquement, au premier démarrage.

#### Mettre à jour depuis la 4.0.0

1. **Sauvegardez d'abord** : arrêtez le service, copiez le dossier `~/.memoria` ailleurs, relancez le
   service. Les bases sont transformées au premier démarrage de la nouvelle version, et aucune commande
   ne permet de revenir en arrière : pour revenir à l'ancienne version, il faudra remettre cette copie.

   ```sh
   memoria stop
   cp -R ~/.memoria ~/memoria-sauvegarde-4.0.0
   memoria start
   ```

2. Pour cette mise à jour, passez par le Terminal plutôt que par le bouton de l'interface : sur une
   installation 4.0.0, le bouton peut échouer sans pouvoir se réparer seul.

   ```sh
   memoria update
   ```

3. Vérifiez : la commande suivante doit afficher `5.0.0`.

   ```sh
   memoria --version
   ```

4. Si l'étape 2 échoue, ou répond « Déjà à jour » alors que l'étape 3 n'affiche pas 5.0.0 :

   ```sh
   cd ~/openclaw-memoria && git pull --ff-only && npm ci && npm run build && memoria stop && memoria start
   ```

   puis refaites l'étape 3.

5. Facultatif. Une installation 4.0.0 suit la branche de développement `memoria-v1` et continue de la
   suivre après cette mise à jour : chaque `memoria update` apporte alors les correctifs dès qu'ils sont
   publiés, pas seulement les versions. Pour ne plus recevoir que les versions publiées :

   ```sh
   MEMORIA_BRANCH=stable sh ~/openclaw-memoria/scripts/install-memoria.sh
   memoria stop && memoria start
   ```

**Vous utilisiez l'ancien plugin OpenClaw (3.x) ?**
1. Sauvegardez d'abord `~/.openclaw/workspace/memory/memoria.db` et le dossier
   `~/.openclaw/extensions/memoria`. Connecter OpenClaw à cette version **remplace** ce dossier par le
   nouveau plugin.
2. Installez cette version, puis connectez OpenClaw depuis l'écran Agents.
3. Importez l'ancienne mémoire (l'identifiant est donné par `memoria agents`) :

   ```sh
   memoria import --instance <id> --legacy ~/.openclaw/workspace/memory/memoria.db
   ```

   Les anciens souvenirs arrivent dans la Revue, à valider.

#### Problèmes connus

- Pas encore de commande de sauvegarde ni de restauration : copiez `~/.memoria`, service arrêté
  (et le dossier des données, si vous l'avez mis ailleurs).
- Aucune notification quand une nouvelle version sort.
- Le démarrage automatique à l'ouverture de session n'a pas encore été vérifié sur un Mac neuf.
- Données sur un disque externe : Memoria attend que le disque soit branché. Ce cas n'a pas encore été
  vérifié à l'ouverture de session. Évitez aussi Bureau et Documents si iCloud les synchronise : `memoria move`
  ne le détecte pas.
- L'installateur ne met pas en place tout seul l'import automatique ni la surveillance du service : il
  faut lancer `sh ~/openclaw-memoria/scripts/install-launch-agents.sh` une fois (macOS).
- Relancer l'installateur alors que le service tourne déjà ne le redémarre pas : lancez ensuite
  `memoria stop && memoria start`.
- Sous Linux, pas de démarrage automatique : lancez `memoria start` après chaque redémarrage.
- L'app de barre des menus n'est pas encore notarisée par Apple. Elle n'est pas nécessaire :
  l'installateur ne l'installe pas.
- Le rappel peut encore placer un souvenir hors sujet devant les bons, mais nettement moins qu'avant.

### English

Memoria is a local memory shared by your AI agents (Claude Code, Codex, OpenClaw, any MCP agent). It
runs on your own machine: a background service, a web interface and an MCP server. This release gathers
five months of work since 4.0.0. It also replaces the former OpenClaw plugin (3.x releases).

#### Install

On macOS, in the Terminal (Node.js 20 or newer, 22 LTS recommended):

```sh
curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/stable/scripts/install-memoria.sh | sh
```

Setup takes about a minute. It starts the service, registers it to start at login and opens the
interface. On first launch, pick an intelligence engine. Without one, Memoria records conversations but
extracts no memories from them.

Installs now follow the **stable** channel: `memoria update` only brings released versions. To follow
day-to-day development instead, put `MEMORIA_BRANCH=memoria-v1` before `sh` in the command above (and
`memoria-v1` instead of `stable` in the address).

#### What changes for you

**A rebuilt interface**
- Every screen has been rebuilt: light and dark mode following the system, five languages (English,
  French, Spanish, Portuguese, German).
- Dashboard, memory map, usage charts, and a "What the AI sees" screen that shows what an agent really
  receives on recall.
- A maintenance screen to correct, merge or forget a memory.

**More flexible, safer engines**
- Extraction can run on a ChatGPT subscription (Codex CLI), with fallback engines.
- Choice of embedding engine (local or online), pinned in the configuration.
- When an engine fails, Memoria says so: recall and capture report themselves as "degraded", and the
  agent gets a clear instruction.
- Usage per model: tokens in and out and estimated cost, local engines included.
- `memoria doctor` reports a missing intelligence engine or a missing embedding engine.

**Your privacy**
- By default, nothing about payroll, health or identity is ever sent to a model.
- The sensitive filter is grouped by category (payroll, admin, banking, identity, health, access…).
  You can allow some for your own agents, for example your paperwork (`[triage] sensitive_allow =
  ["admin"]`): those memories stay in the agent's private memory and never enter the team space.
- Secrets are masked before anything leaves: one-time codes, IBANs, card numbers, access tokens.
- A log shows what left the machine.

**Your data, wherever you want it**
- Choose its folder when you install, with `MEMORIA_HOME` before `sh`:
  `curl … | MEMORIA_HOME="/Volumes/MyDisk/memoria" sh`.
- Change it whenever you want: `memoria move --to <folder>`. Memoria stops, moves everything, then starts
  again at the new location, including at the next login. Connected agents and the automatic import
  follow. Before, the automatic start went back to the old, empty folder.
- To another disk, the old folder is removed only once the copy has been checked. A synced folder (iCloud
  Drive, Dropbox) or a network volume is refused: it can damage the data.

**A more reliable memory**
- Pin a memory, or give it an expiry date.
- Every recalled memory says why it came up and whether it is disputed or replaced.
- Agents can report which memories helped them, and ranking learns from that feedback.
- Fairer recall: a memory that shares a single word with the question no longer counts as close in
  meaning, and being recalled often no longer pushes a memory up (only "useful" feedback counts).
  Measured on 25 real questions: the right memory comes first 22 times instead of 18, and off-topic
  results in the top three drop from 40% to 13%.
- New tools for agents: `memoria_brief` (where a topic stands), `memoria_correct`, `memoria_pin`,
  `memoria_set_expiry`, `memoria_feedback`, `memoria_capture_status`, `memoria_ideas`.

**Review and triage**
- The review queue can be sorted by kind, author and importance.
- Optional automatic validation (`memoria triage auto-validate`) for people who have no time to review
  everything, with a list of validated memories so you can undo.
- Case follow-up (optional, off by default): passing states stay visible for at most 60 days.

**Import**
- Import a ChatGPT export: `memoria import chatgpt`.
- Import the past conversations of a connected agent.
- Automatic import every 6 hours and a service watchdog, on any Mac:
  `sh ~/openclaw-memoria/scripts/install-launch-agents.sh` sets them up with your machine's paths (put
  `MEMORIA_AUTO_VALIDATE=1` in front for automatic validation after each import).

**Teams and several machines**
- A team space with guardrails: nothing sensitive, secret or tied to a client gets in.
- Sync between machines now carries this team space only (see "Breaking changes").

**Install and update**
- A real version number: `memoria --version`, the interface and the service show 5.0.0 (they all used
  to show 0.1.0).
- The installer follows the stable channel, installs exactly the tested dependencies (`npm ci`) and
  says clearly when the requested channel does not exist.
- Right after installing, the service can tell which revision it runs.
- Running the installer again on an existing installation keeps its channel, and refuses to erase local
  changes or commits.

**Speed and stability**
- On macOS, the service runs with an app's priority instead of being throttled like a background job.
  Measured on a copy of real data while another program was reading the disk: a cold recall went from
  about 50 s to about 1.2 s. This is the likely cause of the 25 to 30 s recalls seen in use, which the
  new logging will confirm.
- The recurrences screen shows up at once: the detection runs afterwards, bounded, at most every 6 hours
  (it could freeze the service for two minutes on a large memory).
- Every recall logs its CPU time and its waits, so a slowdown can be traced to computing, disk or a lock.
- Recall now searches only the memories that can be recalled, so it is much faster on a large memory.
- The service no longer freezes during heavy work (map, triage, index repair, imports).
- Updating from the interface button also works when the service runs in the background, and it resumes
  a build that had failed.

#### Breaking changes: read before updating

1. **Sync between machines.** By default, only the team space travels now. The personal space and
   memories tied to a client are never sent or received anymore, even if an older configuration listed
   them. Project and shared-topic spaces only travel if they are listed in `[sync] scopes` in the
   configuration file. The sync resume format changed too: **update the hub and every linked machine
   on the same day.**
2. **Writing to the team space.** An agent must be allowed to write there. OpenClaw agents never write
   there.
3. **Renamed category.** The "erreur" category becomes "error" in existing databases, automatically, on
   first start.

#### Updating from 4.0.0

1. **Back up first**: stop the service, copy the `~/.memoria` folder somewhere else, start the service
   again. Databases are converted on the first start of the new version, and no command can undo that:
   to go back to the old version, you will need to put this copy back.

   ```sh
   memoria stop
   cp -R ~/.memoria ~/memoria-backup-4.0.0
   memoria start
   ```

2. For this update, use the Terminal rather than the interface button: on a 4.0.0 installation, the
   button can fail with no way to recover on its own.

   ```sh
   memoria update
   ```

3. Check: the following command must print `5.0.0`.

   ```sh
   memoria --version
   ```

4. If step 2 fails, or answers "Already up to date" while step 3 does not print 5.0.0:

   ```sh
   cd ~/openclaw-memoria && git pull --ff-only && npm ci && npm run build && memoria stop && memoria start
   ```

   then do step 3 again.

5. Optional. A 4.0.0 installation follows the `memoria-v1` development branch and keeps following it
   after this update: each `memoria update` then brings fixes as soon as they are pushed, not only
   releases. To receive released versions only:

   ```sh
   MEMORIA_BRANCH=stable sh ~/openclaw-memoria/scripts/install-memoria.sh
   memoria stop && memoria start
   ```

**Were you using the former OpenClaw plugin (3.x)?**
1. First back up `~/.openclaw/workspace/memory/memoria.db` and the `~/.openclaw/extensions/memoria`
   folder. Connecting OpenClaw to this release **replaces** that folder with the new plugin.
2. Install this release, then connect OpenClaw from the Agents screen.
3. Import the old memory (`memoria agents` gives the id):

   ```sh
   memoria import --instance <id> --legacy ~/.openclaw/workspace/memory/memoria.db
   ```

   The old memories land in Review, ready to validate.

#### Known issues

- No backup or restore command yet: copy `~/.memoria` while the service is stopped
  (and the data folder, if you put it somewhere else).
- No notification when a new version is out.
- Starting at login has not yet been checked on a brand-new Mac.
- Data on an external disk: Memoria waits for the disk to be plugged in. This has not been checked at login
  yet. Also avoid Desktop and Documents if iCloud syncs them: `memoria move` does not detect that.
- The installer does not set up automatic import or the service watchdog by itself: run
  `sh ~/openclaw-memoria/scripts/install-launch-agents.sh` once (macOS).
- Running the installer again while the service is already running does not restart it: run
  `memoria stop && memoria start` afterwards.
- On Linux there is no start at login: run `memoria start` after each restart.
- The menu bar app is not yet notarized by Apple. It is not needed, and the installer does not install
  it.
- Recall can still rank an off-topic memory above the right ones, though much less often than before.
