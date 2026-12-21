# Memoria V3 — TODO de passation

> **Reprise après une pause : commence par [`00-POINT-DE-REPRISE.md`](00-POINT-DE-REPRISE.md)** — état, décisions en attente, ordre des prochaines actions.

> **But** : reprendre le travail SANS contexte oral. Lire d'abord `STATUS.md` (état mesuré), puis ce
> fichier, puis `DECISIONS-LOG.md`. Spec gelée = `PLAN-Memoria-v3-2026-06-03.md` (dossier dev).
> Carte des agents/mémoires du réseau = `AGENTS-RESEAU.md` (snapshot juin).
> Installer / mettre à jour une autre machine = `INSTALLER-ET-METTRE-A-JOUR.md`.
>
> **Dernière session : `JOURNAL-2026-08-28.md`** — refonte de l'interface sur shadcn/ui (PR #26),
> 16 écrans migrés, ancien CSS supprimé, deux correctifs serveur. Session précédente :
> `JOURNAL-2026-08-27.md` (PR #20 à #24, 80 commits d'audit) — à lire en entier avant de toucher
> `packages/daemon/src/server.ts`, `packages/core/src/engine/memoria.ts`, `packages/mcp/src/serve.ts`
> ou `apps/desktop/src-tauri/src/lib.rs`. Puis `PHASES-1-2-3-2026-08-25.md` et
> `AUDIT-CONSOLIDATION-2026-08-24.md` (contexte), et `PASSATION-2026-08-04.md` § 3-4 (remarques non
> appliquées + pièges de diagnostic, toujours valables).
>
> **Cet inventaire a été refait de bout en bout le 28/08 contre le code et les commandes**, pas
> recopié. Plusieurs consignes de la version précédente étaient fausses ou périmées : elles sont
> corrigées ci-dessous, avec la preuve.

## Reprendre le travail

```bash
cd ~/openclaw-memoria        # branche memoria-v1
npm install && npm run build && npm test   # 100 % vert AVANT toute modif (1 091 tests au 28/08)
memoria stop && memoria start              # le daemon pointe sur packages/*/dist : relancer après un rebuild
```

- Le « juge du produit » = `packages/core/test/benchmark.test.ts` (anti-fuite = 0). Toute évolution du
  recall doit le laisser vert.
- Règle anti « mort silencieuse » : aucun catch muet ; tout chemin actif a un test qui le prouve.
  ~106 bugs legacy documentés dans `port-map.json` — ne pas les réintroduire.
- Règle de session : **test rouge avant correctif**, puis vert ; on regarde l'écran (UI) avant de dire « fait ».
- Auteur git = **Hello-Azur**. `.claude/`, `dist/`, `*.tsbuildinfo` gitignorés.
- ⚠️ `npm test` sous un `HOME` temporaire fait échouer 2 fichiers (`core/test/secrets.test.ts` a besoin
  du Trousseau de la session ouverte, `daemon/test/lock-race.test.ts` est sensible à la charge) : ce
  n'est pas une régression.

---

# ⛳ DÉCISIONS QUI N'APPARTIENNENT QU'À RÉMI

Rien de tout cela n'est du travail technique en attente : ce sont des choix. Tant qu'ils ne sont pas
tranchés, les tâches qui en dépendent sont bloquées, et personne d'autre ne peut décider à sa place.

| # | Décision | Ce qu'elle débloque | Ce qu'il faut savoir pour trancher |
|---|---|---|---|
| D1 | **Nom de version publique** : « Memoria 1.0 » (nouvelle génération) ou « 4.0 » (continuité v3.x) ? | Le tag, les notes de version, la page publique | Ouvert depuis le `DECISIONS-LOG.md` du 10/06, jamais clos. Aujourd'hui **trois numérotations coexistent** : paquets en `0.1.0`, dernier tag `v4.0.0`, produit appelé « V3 ». |
| D2 | **Scope npm** : créer un compte npm et publier sous quel nom ? | La publication des 4 paquets, et donc des installations sans compilation | ⚠️ **`@memoria` ne nous appartient pas** : `npm view @memoria/cli` renvoie un paquet d'un tiers (18 versions). Impossible d'y publier. `npm whoami` → `ENEEDAUTH` : aucun compte n'est même connecté. En revanche `memoria-plugin` est libre. Coût : gratuit, ~1 h de mise en place. |
| D3 | **Notarisation de `Memoria.app`** : feu vert + Apple ID et mot de passe d'application | La distribution de l'app bureau | Mesuré : `spctl -a -vvv -t exec /Applications/Memoria.app` → `rejected · source=Unnotarized Developer ID`, `xcrun stapler validate` → pas de ticket. **Sur le Mac d'un ami, macOS refuse de l'ouvrir.** Memoria fonctionne entièrement sans l'app — ce n'est pas bloquant pour l'usage, seulement pour l'app. |
| D4 | **Renommer le dépôt** `openclaw-memoria` → `memoria` | La cohérence du nom public | Le produit n'est plus un plugin OpenClaw. Attention : le nom du dépôt est écrit en dur dans `install-memoria.sh` et dans toutes les docs ; GitHub redirige, mais il faudra repasser dessus. |
| D5 | **Adaptateur PUSH pour Claude Code** (hooks) : on le fait ou on assume le pull ? | Que la mémoire serve vraiment au quotidien | C'est **le manque qui pèse le plus sur la valeur ressentie**. Aujourd'hui Claude Code et Codex sont en *pull* pur : l'agent doit décider d'appeler `memoria_recall`. Résultat rapporté : ~12 recalls depuis juin pour 11 000+ souvenirs stockés. Les hooks existent déjà… mais **uniquement pour OpenClaw** (`packages/core/src/agents/register.ts:219-268`). |
| D6 | **Ré-extraction payante** (~0,30 $) pour nettoyer les corrélations | Un graphe moins bruité | ⚠️ **Ne pas dire oui tout de suite** : l'outil n'existe pas (aucune commande ni route de ré-extraction, grep vide) et, tant que `reinforceCooccurrence` tourne sans condition, une ré-extraction ajouterait de bonnes relations **par-dessus** le bruit sans le retirer. Il faut d'abord décider du sort des arêtes `related_to` existantes. Voir T13. |
| D7 | **Confirmer les décisions produit du 27/08** (implémentées, réversibles) | Rien : elles tournent déjà | Les agents **écrivent** dans le scope partagé `user` par défaut ; OpenClaw reste en **lecture seule** sur `user` (bot de canal exposé à des tiers) ; « Revue d'abord » et « Pause » s'appliquent aussi aux faits déclarés ; un fait déclaré n'est dédoublonné qu'en exact. Si Rémi ne confirme pas : revenir à `can_write=false` par défaut (`grantDefaultUserWrite` + `pairAssistant`, `memoria.ts`). |

---

# 🔴 P0 — Ce qui bloque la diffusion ailleurs

### T1. `main` est figée au 31/03 et montre un autre produit
**Mesuré** : `origin/main` = `4556c4d` (31/03/2026). `git rev-list --count origin/main..origin/memoria-v1`
= **365**. `git rev-list --count origin/memoria-v1..origin/main` = **0** → `main` ne contient
strictement rien d'unique, c'est un **fast-forward pur, sans rien à perdre**. Le README de `main`
décrit l'ancien plugin OpenClaw v3.22.3 (« 21 memory layers ») et `main` n'a même pas `docs/v3/`.

**Pourquoi ça compte** : quiconque ouvre la page du dépôt (un ami, un collègue, Rémi sur une autre
machine) lit la description d'un produit qui n'existe plus ; un `git clone` sans `--branch memoria-v1`
récupère du code de mars qui ne compile pas. Le script d'installation s'en sort (il force la branche,
`install-memoria.sh:19`), mais toute lecture humaine du dépôt est trompeuse.

**Effort** : S. `git push origin memoria-v1:main` (fast-forward), puis vérifier la page publique.

### T2. Aucun tag ne repère l'état actuel
**Mesuré** : `git tag --contains HEAD` → vide. `git describe --tags HEAD` → `v4.0.0-272-g973dedf` :
272 commits sans repère. Dernier tag `v4.0.0` du 21/07. Aucun job de release dans
`.github/workflows/ci.yml` (build + test seulement).

**Pourquoi ça compte** : impossible de dire à une autre machine « installe la version X », ni de
revenir en arrière si une mise à jour casse quelque chose — `memoria update` prend toujours le sommet
de la branche. **Dépend de D1.** **Effort** : S.

### T3. `Memoria.app` n'est pas notarisée
Voir **D3**. Signée Developer ID (<TEAM_ID>), hardened runtime, mais aucun ticket. Aucune config de
notarisation dans `tauri.conf.json`, aucune variable `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID`,
aucun job en CI. **Effort** : M (process Ostara déjà connu).

### T4. Publication npm impossible en l'état
Voir **D2**. 4 paquets prêts (`files:[dist]` + `publishConfig.access=public` déjà posés, web reste
`private`), mais le scope est détenu par un tiers et aucun compte npm n'est connecté.

**Conséquence tant que rien n'est publié** : chaque installation passe par un clone git + compilation
locale, et la commande à coller dans un agent reste un chemin absolu vers
`~/openclaw-memoria/packages/mcp/dist/bin.js`, différent sur chaque poste. **Effort** : M.

---

# 🟠 P1 — Travail à faire (aucune décision requise)

### T5. `memoria doctor` annonce « ✓ OK » sans moteur d'IA configuré
**C'est le pire scénario pour un non-technicien** : la seule commande de diagnostic dit que tout va
bien pendant que rien ne se mémorise.

**Vérifié à trois niveaux** : (1) sortie réelle sur une mémoire vide — aucune section moteur, conclut
« État : ✓ OK » ; (2) `DoctorReport` (`packages/core/src/types.ts:500-519`) n'a **aucun champ**
moteur/fournisseur ; (3) les seuls `warnings.push` de `doctor()`
(`packages/core/src/engine/memoria.ts:3359`, warnings aux lignes 3377-3412) couvrent pause, WAL
bloqué, révisions et latence — jamais l'absence de moteur, donc `ok = warnings.length === 0` reste
vrai. Et le texte d'aide de la commande promet « stockage, **moteur d'IA**, activité… »
(`packages/cli/src/commands/doctor.ts:14`).

**Correction** : ajouter l'état du moteur au `DoctorReport` (fournisseur, modèle, clé présente ou non)
et pousser un avertissement bloquant quand il manque — « Aucun moteur d'IA configuré : Memoria capture
les conversations mais n'en extrait aucun souvenir. Ouvre `memoria ui` → Réglages → Moteur
d'intelligence. » Tant que c'est le cas, `ok` doit être **false**. Ajouter un test qui verrouille :
config sans moteur → `doctor` ne renvoie jamais ✓ OK. **Effort** : S.

### T6. Le message d'échec « dépôt sale » est du git brut en anglais
**Le cas d'échec le plus probable en pratique** : il suffit qu'un agent ou un éditeur ait touché un
fichier du dossier.

**Mesuré, sur les deux canaux** (CLI et bouton de l'UI) : l'échec est **propre** — `exit=1` /
`ok=false`, HEAD inchangé, marqueur inchangé, daemon toujours vivant sur l'ancien build, interface
servie inchangée. Rien n'est cassé à moitié. Le problème est **uniquement le texte** :

```
Command failed: git -C /Users/…/openclaw-memoria pull --ff-only
error: Your local changes to the following files would be overwritten by merge: packages/web/src/App.tsx
Please commit your changes or stash them before you merge. Aborting
```

**Correction** : dans `explainFailure()` (`packages/daemon/src/update.ts:183`, qui ne traduit
aujourd'hui que « npm introuvable » et « git introuvable »), ajouter un cas
`would be overwritten by merge` / `Please commit your changes` → texte français actionnable
(« Ce dossier contient des modifications locales (fichiers : …). Memoria ne les écrase pas. Tape
`cd ~/openclaw-memoria && git stash` puis relance la mise à jour, ou demande à Rémi. »), plus un cas
« Not possible to fast-forward » (branche divergente). Faire remonter la liste des fichiers en cause
pour que l'UI l'affiche proprement. **Effort** : S.

### T7. Mise à jour à distance : rien n'existe
**C'est la moitié de la demande de Rémi, et elle n'a aucune réponse produit aujourd'hui.**

**Vérifié** : le serveur d'admin écoute en dur sur la boucle locale
(`server.listen(opts.port ?? 0, '127.0.0.1', …)`, `packages/daemon/src/server.ts:1246`) avec en plus
un filtre anti-DNS-rebinding (`isLoopbackHost` / `isAllowedOrigin` → 403). Le second listener, celui
de la synchro entre machines, ne sert **que** `/v1/sync/*` (5 routes : pairing/complete, snapshot,
pull, push, secrets) : il transporte des souvenirs, jamais une commande d'administration.

**Il manque aussi la moitié amont** : recherche exhaustive (`ls-remote`, `fetch --dry-run`, `behind`,
`rev-list`) → **zéro résultat**. Rien ne compare jamais le dépôt local à `origin`, donc **rien ne dit
jamais qu'une nouvelle version existe**. `GET /v1/admin/version` ne renvoie que la version locale.

**Correction, par ordre de coût** :
- (a) **Sans code, tout de suite** : documenter la procédure Tailscale + SSH (`ssh <machine> 'memoria update'`)
  — c'est l'architecture déjà retenue pour l'accès au PC du collègue.
- (b) Ajouter à `currentVersion()` un `git ls-remote origin memoria-v1` avec cache court (1 h) et
  timeout, comparé à HEAD → `{ behind, remote_sha }` ; pastille « Nouvelle version disponible » dans
  Réglages et bouton renommé « Mettre à jour maintenant ». **Coût faible, gain direct.**
- (c) **Propre** : route `POST /v1/sync/update` sur le listener LAN, réservée aux pairs déjà appairés
  (même HMAC que `peer-auth.ts`), déléguant à `pullAndBuild()` + `scheduleRestart()`, plus un bouton
  « Mettre à jour cette machine » en face de chaque machine de l'écran Partage.

**Effort** : S pour (a) et (b), M pour (c).

### T8. Le chemin launchd — le vrai démarrage sur un Mac tiers — n'est validé par aucun test réel
Sur macOS le script fait `memoria autostart on` **sans condition** (`scripts/install-memoria.sh:103`) :
ni question, ni variable d'environnement pour refuser. Comme le label est la constante
`fr.primo-studio.memoria` (`packages/core/src/control/autostart.ts`) et que `launchctl bootout` est
scopé à l'**UID** et non à `$HOME`, toute simulation sur cette machine ferait tomber le service de
production. Le démarrage sous launchd, la reprise après redémarrage et le KeepAlive restent donc
**NON VÉRIFIÉS** en conditions neuves. Les tests existants (`packages/cli/test/install-script.test.ts`)
n'utilisent que de faux outils : ils vérifient la **séquence** des commandes, jamais le vrai launchd.

**Correction** : (1) rendre le script testable — accepter `MEMORIA_SKIP_AUTOSTART=1` et/ou un
`MEMORIA_AUTOSTART_LABEL` surchargeable ; (2) **valider une vraie fois** le chemin launchd sur une
machine jetable (VM ou second compte macOS) **avant** d'installer chez un ami. C'est le seul trou de
couverture restant sur le parcours d'installation. **Effort** : S + une demi-heure de VM.

### T9. Aucune commande de sauvegarde / restauration
**Le manque dont la conséquence est la plus irréversible de toute la liste.** Vérifié : `grep backup`
dans `packages/cli/src` et `packages/daemon/src/server.ts` = **vide**. Il n'existe que le `.backup` de
migration et `memoria move --to <dir>`, qui **déplace** tout. Point ⚪ de `PLAN-vs-REALISE.md`
(Phase 5, §11), ouvert depuis juin.

11 000+ souvenirs, une seule copie, sur un seul disque. Un SSD qui lâche ou un `memoria forget`
malheureux, et la mémoire de tous les agents disparaît. **Effort** : M.

⚠️ Piège à traiter en même temps : `db_registry` stocke des chemins **ABSOLUS**
(`packages/core/src/storage/registry.ts:506`), donc copier un `storage_root` et l'ouvrir fait ouvrir
et migrer les bases **d'origine** — piège avéré pendant la relecture. Toute sauvegarde naïve est
dangereuse tant que ce n'est pas réglé.

### T10. Refus de droits et isolation incomplets sur les faits PARTAGÉS
Six constats du 27/08, tous sur la mémoire partagée `user` devenue inscriptible. **À traiter en
premier : `knownAboutPerson`** — c'est le seul de la série qui touche la promesse n°5 du README
(« isolation client = non négociable, 0 % de fuite »).

- [ ] `packages/core/src/engine/memoria.ts:542` — `knownAboutPerson` n'applique pas
      `passesClientIsolation` : un fait cloisonné sous un client peut ressortir.
- [ ] `packages/daemon/src/server.ts:1011` — les refus de policy dans correct/merge/pin/expiry ne
      passent pas par `mapScopeErrors` → **500 au lieu de 403**.
- [ ] `memoria.ts:1341` — `reinforceFacts` écrit dans la base partagée (used_count,
      relevance_weight, expertise) sur simple `can_read` : un agent en lecture seule modifie le
      classement pour **tous**.
- [ ] `memoria.ts:2482` — `forget` avec `ids` incrémente `matched` par base sans vérifier l'existence
      → **le `dry_run` ment** (1 id réel, 3 bases → `{deleted:0, matched:3}`). Dangereux avant un
      effacement de masse.
- [ ] `memoria.ts:2235` — `shareFacts` ne dédoublonne pas contre la base cible (doublons dans `user`),
      et son `INSERT OR IGNORE` (:2247) laisse dormant un id déjà présent en dormant.
- [ ] `server.ts:981` — le corps de `/v1/memory/store_fact` est relayé tel quel, sans liste blanche.

**Effort** : M.

### T11. Hygiène des données : ~35 Mo morts, dormants réindexés, orphelins
Vérifié sur les bases réelles le 27/08.

- [ ] `packages/core/src/vector/vec-table.ts:97` — tables héritées `vec_index_768` / `vec_index_1536`
      jamais supprimées après migration : 1 024 + 5 285 lignes ≈ **35 Mo morts**.
- [ ] `vec-table.ts:178` — `repairVecIndex` réinsère **tous** les embeddings sans filtre de cycle de
      vie : **4 238 des 5 286 vecteurs** du nouvel index sont des faits **dormants** (quarantaine).
- [ ] `packages/core/src/storage/content.ts:387` — `hardDeleteFacts` laisse des orphelins dans
      `fact_entities` (1 orphelin constaté sur copie réelle).
- [ ] `memoria.ts:689` et `:1783` — aucune garde de concurrence sur `scheduleEmbeddings` /
      `indexEmbeddings` : deux `runAll` peuvent tourner en parallèle sur le même index.
- [ ] `memoria.ts:209` — `grantDefaultUserWrite` est une migration de données **hors framework**,
      rejouée à **chaque** construction de Memoria, par n'importe quel processus (CLI, daemon, tests).
- [ ] `storage/registry.ts:506` — chemins absolus dans `db_registry` (voir T9).

**Effort** : M.

### T12. Deux daemons orphelins tournent depuis le 27/08
**Mesuré aujourd'hui** : deux processus `packages/daemon/dist/bin.js --storage-root
/var/folders/.../memoria-ensure-launchd-{KxO67V,t0Y02j}`, démarrés jeudi 09:00, toujours vivants ;
les dossiers temporaires existent encore. Origine : `packages/daemon/test/lifecycle.test.ts` spawne le
**vrai** `dist/bin.js` dans un processus séparé, et `control-routes.test.ts:169` laisse un premier
daemon jamais fermé.

Chaque `npm test` peut donc laisser des daemons résidents qui gardent des bases ouvertes et brouillent
tout diagnostic (« combien de daemons tournent ? » n'a plus de réponse simple — le piège documenté
dans `PASSATION-2026-08-04.md` § 4). Sur une machine tierce, ça donne un produit qui a l'air de fuir.
*(Ceux-là n'ont pas été tués : la session qui les a lancés n'est pas celle qui écrit ces lignes.)*
**Effort** : S.

### T13. Corrélations bruitées : le `related_to` est structurel, et l'outil de ré-extraction n'existe pas
**Vérifié** : `reinforceCooccurrence` (`packages/core/src/cognition/graph.ts:95-101`) crée une
relation `related_to` pour **chaque paire d'entités** d'un même fait — et elle est appelée dans la
transaction de persistance (`cognition/index.ts:154-160`) **même quand la branche LLM a réussi**, en
plus des relations typées. Sans LLM (ou sur échec, `index.ts:120-134`), on retombe sur
`heuristicEntities` avec `relations: []` → il ne reste **que** du `related_to`. La dominance des
relations heuristiques n'est donc pas un réglage à ajuster : elle est **câblée**.

**Point dur** : aucune commande ni route de ré-extraction n'existe (grep
`reprocess|re-extract|rebuild_graph|backfill` dans `server.ts` et `packages/cli/src` = vide). Les
~0,30 $ chiffrés sont **un plan sans outil**. Voir **D6**. **Effort** : L.

### T14. La Revue se re-remplit à chaque import, et son badge télécharge toute la liste
- [ ] **5 révisions** à arbitrer (source : `memoria doctor` du 27/08 ; non re-mesuré).
- [ ] L'auto-import launchd (toutes les 6 h) **re-remplit la Revue à chaque passage**. Décider :
      bouton « tout approuver pour cet agent » vs tri manuel. Une file qui se remplit plus vite qu'on
      ne la vide finit par ne plus jamais être regardée — et `doctor` reste en avertissement
      permanent, ce qui vide le voyant de son sens.
- [ ] `GET /v1/admin/stats` (`server.ts:698`) n'expose **aucun** `review_pending`, donc
      `App.tsx` fait `getReview().then(items => setReviewCount(items.length))` : **la liste entière
      est téléchargée en boucle** juste pour afficher un nombre. Exposer un compteur.

**Effort** : M.

### T15. Synchro inter-machines : le moteur existe, l'usage réel ne tient pas debout
**Existe et testé** : incréments 1 à 5 (provenance + merge LWW, auth machine-à-machine HMAC,
pull/push + curseur, coffre GVK, bootstrap 1 commande), routes `/v1/sync/*` LAN + `/v1/admin/sync/*`,
7 sous-commandes CLI (`status`, `init-hub`, `invite`, `join`, `now`, `revoke`, `leave`).

**Fait le 16/11 (branche `feat/partage-synchro`)** :
- [x] Seul l'espace d'équipe voyage : défaut `scopes = ['org']`, `init-hub --scopes` et
      `invite --scopes` ; `user`, privé et quarantaine jamais servis, acceptés ni repris d'un pair
      (`adoptScope` ne rebranche plus `user`).
- [x] Contrôle PAR PAIR côté hub (snapshot, pull, push, secrets) : espace accordé au pair ET encore
      synchronisé par le hub, sinon 403. À l'arrivée : espace forcé (fait d'un autre espace refusé),
      `critical` et client refusés, un pair ne modifie ou ne supprime que les faits nés chez lui. À
      l'envoi : jamais de dormant, `critical` ni fait marqué d'un client ; l'expiration voyage.
- [x] `join` sur un Mac qui a déjà des agents : l'`org` local prend l'id du hub en emmenant toutes
      les lignes qui y renvoient (politiques, registre des bases, secrets, curseurs, `facts.scope_id`
      et voisins), sans perte ; un join raté remet le Mac comme avant, prévient le hub (plus de pair
      à moitié actif) et se relance avec le même code.
- [x] `bootstrap` retrouve l'`org` par type et organisation : un seul `org` après redémarrage.
- [x] Minuterie de synchro armée juste après le join (plus de redémarrage) ; erreurs de la boucle
      journalisées et visibles dans `sync status`.
- [x] Curseur par numéro d'ordre local (table `sync_seq` créée à la demande dans les seules bases
      partagées touchées par la synchro) : plus de fait perdu quand trois Mac écrivent ensemble.
- [x] `invite` donne l'IP du réseau local (et `<nom>.local`), jamais `0.0.0.0` ; écoute par défaut
      `lan:47600` (IPv4 privée de l'interface du réseau local, résolue à chaque démarrage).
- [x] `init-hub` tire des clés de groupe neuves tant qu'aucun Mac n'est relié.
- [x] `leave` prévient le hub, qui coupe ce Mac.

**Manque pour s'en servir vraiment** :
- [ ] Chiffrement : l'appairage (jeton, clé de signature) et le texte des faits passent en clair
      → TLS, ou au moins appairage scellé par le code. **Reporté** ; en attendant, appairer
      seulement sur le réseau du bureau.
- [ ] Marques de suppression : `forget` ne se propage pas, et un fait devenu `critical`, dormant ou
      client après son envoi reste chez les pairs. **Reporté.**
- [ ] Incrément 6 : relais NAS de secours et `sync verify` (réconciliation / anti-dérive) — absents.
      Sans eux, le risque assumé par la spec (perte du hub = état canonique perdu) n'a aucun filet.
- [ ] `sync rotate-key` absent : aucun moyen de faire tourner la clé du groupe si une machine est perdue
      (un Mac révoqué garde les clés). **Reporté.**
- [ ] Aucune découverte réseau (pas de mDNS/Bonjour) : `invite` affiche désormais l'IP du réseau
      local et le nom `<nom>.local`, mais il faut encore la taper sur l'autre Mac.
- [ ] `SyncEngine.shareSecret` n'a **aucun appelant** : le partage de secrets n'est branché sur aucun bouton.
- [ ] Machines A (Mac Studio) et B (iMac) : **état inconnu depuis le 04/08** — ni version, ni
      `[llm.embeddings]`, ni `built_sha`. À vérifier sur place (`memoria doctor` + `/v1/health`).

En pratique aucune des trois machines n'est reliée, et le premier `sync join` demandera de connaître
l'IP du hub, d'ouvrir le pare-feu macOS et de vérifier que les deux machines ont le même build : trois
obstacles qu'un non-technicien ne franchit pas seul. **Effort** : L.

### T16. Gateway OpenClaw arrêtée depuis le 24/08
**Mesuré** : le lien de l'adaptateur est en place (`~/.openclaw/extensions/memoria` →
`~/openclaw-memoria/packages/adapter-openclaw`, posé le 24/08 11:33) et `~/.openclaw/openclaw.json`
porte `allowConversationAccess: true`, `allowPromptInjection: true`. Mais **aucun processus gateway ne
tourne** (`ps aux | grep -i openclaw` → rien) ; aucun service launchd OpenClaw dans
`~/Library/LaunchAgents` (seuls les deux plists Memoria y sont).

La branche OpenClaw/Merlin du réseau d'agents est donc morte depuis 4 jours : rien n'est capturé côté
WhatsApp/Telegram, la décision produit du 27/08 (OpenClaw en lecture seule sur `user`) n'est plus
exercée par personne, et le code de l'adaptateur n'est plus testé en conditions réelles.
**Effort** : S.

### T17. 18 alertes Dependabot — ⚠️ l'ancienne consigne était FAUSSE
**Le TODO et le STATUS précédents disaient** : « 18 alertes sur `main` (branche figée depuis mars) →
remettre `main` au niveau de `memoria-v1` ». **C'est faux, et le remède ne soigne rien.**

**Mesuré** : `gh api /repos/Primo-Studio/openclaw-memoria/dependabot/alerts` → 18 alertes ouvertes
(4 high, 12 medium, 2 low) sur hono ×7, fast-uri ×3, ip-address ×3, postcss ×2, @hono/node-server,
body-parser, esbuild. Ces 6 paquets ont **0 occurrence** dans le `package-lock.json` de `main`
(18 Ko, 42 entrées) et **1 chacune** dans celui de `memoria-v1`. **Aligner `main` laissera les 18
alertes debout** (le faire reste juste — voir T1 — mais pour une autre raison).

**Bonne nouvelle sur le risque réel** : traçabilité faite. hono / ip-address / fast-uri / body-parser
arrivent tous par `@modelcontextprotocol/sdk@1.30.0` (express, ajv, @hono/node-server) — **chemins
serveur HTTP jamais instanciés**, `packages/mcp/src/serve.ts:766` n'utilise que
`StdioServerTransport`. postcss et esbuild viennent de vite 7 / vitest 4 (outillage de build).
**Surface d'exécution réelle : nulle.** Restent 18 pastilles rouges sur la page publique et des PR
Dependabot qui continuent d'arriver.

**Correction** : des `overrides` existent déjà dans le `package.json` racine (fast-uri, hono,
body-parser, esbuild) et **n'ont pas fait tomber les alertes** — il faut de vraies montées de version,
ou une montée du SDK MCP. `npm audit` sur `memoria-v1` : 6 paquets vulnérables, `fixAvailable: true`
partout. **Effort** : S.

---

# 🟡 P2 — Ensuite

### T18. Portabilité et confort de l'installation
- [x] ~~`install-memoria.sh` fait `npm install` alors qu'un `package-lock.json` est versionné~~ →
      `npm ci` depuis la 5.0.0 (sans repli : un lock désynchronisé est un défaut à corriger dans le
      dépôt, pas à masquer chez l'utilisateur ; un test vérifie que les numéros de version du lock
      suivent les manifestes).
- [x] ~~le `npm run build` de l'installateur ne pose jamais le marqueur de build~~ → posé après le
      build depuis la 5.0.0, au SHA **court** que compare `memoria update`.
- [ ] Prérequis Node : donner le lien direct du `.pkg` macOS Apple Silicon et une phrase simple
      (`install-memoria.sh:47`). Outils Apple : écrire **la commande complète à recopier** dans le
      message de relance (`:38`) — le `curl | sh` d'origine n'est plus sous les yeux après 5 min
      d'attente et un Terminal fermé.
- [ ] `memoria pair` : ajouter « (copie-colle la ligne ci-dessus telle quelle dans le chat de
      l'agent, tu as 10 minutes) » et, si possible, `pbcopy` avec confirmation « ✓ commande copiée ».
      La ligne fait ~200 caractères et commence par un chemin absolu : impossible à retaper.
      (`packages/cli/src/commands/pair.ts`)
- [x] ~~Plist d'auto-import et de surveillance aux chemins d'un seul poste~~ → depuis la 5.0.0, les
      deux plists de `scripts/` sont des **modèles** (`__MEMORIA_REPO_DIR__`, `__HOME__`) remplis et
      chargés par `scripts/install-launch-agents.sh`, et `auto-import.sh` tire tout de la machine
      (dépôt = dossier du script, données et journal sous `$HOME`, node du service Memoria, puis du
      PATH, puis des emplacements habituels). Reste : le proposer depuis la CLI ou l'installateur.
- [ ] Service launchd et chemin Node en dur : `daemonProgramArguments()`
      (`packages/daemon/src/client.ts:201`) inscrit `process.execPath`, soit un chemin du genre
      `~/.nvm/versions/node/<version>/bin/node` (vérifié par `ps` sur un service réel). Plusieurs
      versions de Node cohabitent souvent sous nvm : le jour où celle-là est supprimée,
      le service ne démarre plus au login — et `memoria update` ne répare pas, puisque son
      redémarrage passe par ce même Node. → vérifier l'existence du chemin au démarrage et le
      signaler dans `doctor` ; réécrire le plist si le chemin devient invalide.

### T19. Marqueur de build, versions affichées, redémarrage
- [ ] **Normaliser le marqueur** : `gitSha()` (`packages/daemon/src/update.ts:117`) produit du SHA
      **court**, `lastBuiltSha()` (:159) renvoie le contenu brut, `needsRebuild()` (:179) compare en
      égalité stricte. Or le `.memoria-built-sha` de production contient le SHA **long** (41 octets,
      posé à la main par une session précédente) → `rebuilt=true` à **chaque** appel : npm install +
      build + redémarrage du daemon même quand il n'y a rien de neuf, avec le message trompeur
      « Aucune nouveauté, mais le build était en retard sur les sources — reconstruit ».
      → `raw.slice(0, 7)` dans `lastBuiltSha()` (ou comparaison par préfixe). En attendant, sur cette
      machine : `git rev-parse --short HEAD > ~/openclaw-memoria/.memoria-built-sha`.
- [x] `packages/web/src/screens/Settings.tsx:701` : `setNote(r.message + (r.changed ? … ))` et le
      rafraîchissement de version sont conditionnés à `r.changed`, alors que le daemon planifie son
      redémarrage sur **`r.rebuilt`** (`server.ts:1013`). Dans le cas « pas de nouveauté git mais
      build en retard » — exactement celui que provoque le point ci-dessus — l'utilisateur ne voit
      pas le rappel « recharge cette page dans ~10 s » pendant que le service coupe.
      → **Fait (5.0.0)** : le rappel suit `r.rebuilt` ; la relecture de version juste après la mise
      à jour est retirée (elle partait vers l'ancien daemon).
- [x] `GET /v1/admin/version` (`server.ts:998`) renvoie le SHA du **dépôt**, pas du build chargé ;
      seul `/v1/health.built_sha` dit la vérité, et l'UI ne l'affiche pas.
      → **Fait (5.0.0)** : la route renvoie la version ET la révision du code chargé (marqueur de
      build lu au démarrage, HEAD seulement sans marqueur), `versionInfo` dans `update.ts`. Avant,
      juste après une mise à jour par le bouton, l'écran affichait l'ancien numéro avec la nouvelle
      révision.
- [ ] `scheduleRestart` (`update.ts:262`) transmet `--storage-root` mais **pas** `--config` : sans
      effet sur une installation standard, mais une machine lancée avec un `--config` personnalisé
      redémarrerait sur la mauvaise configuration après une mise à jour.
- [ ] Port stable persisté dans `config.toml` (réutilisé par `ensureDaemon` et le plist) +
      `admin_token` stable dans `storageRoot/admin_token` : aujourd'hui le port change à chaque
      démarrage (mesuré : 56414 aujourd'hui, 56775 le 27/08) et il faut refaire l'appairage de l'UI
      après chaque mise à jour. **Pour un non-technicien à distance, c'est le moment exact où il
      abandonne.**

### T20. Planificateurs jamais déclenchés
- [ ] `decayCognition()` existe mais **n'a aucun appelant** : ni `setInterval` quotidien, ni option
      `memoria doctor --decay`. Le graphe et les poids de pertinence ne vieillissent donc jamais — les
      anciennes corrélations gardent le même poids que les récentes, ce qui **aggrave le bruit de T13**.
- [ ] Le WAL n'est rejoué qu'au démarrage du daemon ou au prochain `capture_turn` : quand le moteur
      redevient disponible après une panne (clé expirée, Ollama éteint), la file reste en attente sans
      que rien ne le signale. → rejeu sur `POST /v1/admin/llm_extraction` ou sur un tick `llm_health`.

### T21. Six routes servies sans aucun client
Vérifié par recoupement des 93 routes de `server.ts` avec **tous** les appelants (web, CLI, MCP,
adaptateur, client daemon) : `POST /v1/admin/adopt_legacy`, `GET /v1/admin/clusters`,
`POST /v1/admin/dialectic`, `GET /v1/admin/skill_proposals`, `GET /v1/admin/sync/peers`,
`POST /v1/memory/merge` → **aucun appelant**. Du code authentifié, testé, maintenu, que rien n'appelle.
`skill_proposals` en particulier propose des compétences que personne ne peut accepter (pas de route
`skill_accept`) : la couche auto-skill tourne dans le vide. → brancher (outil MCP / écran) ou retirer.

*(Correction d'un faux positif : `review/approve` et `review/reject` **sont** utilisées, via le
gabarit `api.ts:865`. Et aucun écran web n'est orphelin : les 16 fichiers de `packages/web/src/screens/`
ont tous une entrée de navigation.)*

### T22. Isolation client / projet incomplète
Slugification des identifiants de contexte faite le 27/08 (MCP + adaptateur). Manque : le **mapping**
des identifiants reçus contre le registre (rien ne vérifie qu'un `project_id` ou un `client_org_id`
envoyé par un agent correspond à une entrée réelle), et l'isolation **projet → client**
(`passesClientIsolation` ne regarde que `client_org_id`, pas la chaîne projet→client).

Le benchmark anti-fuite reste vert sur le cas testé, mais un agent qui déclare un `project_id` inventé
ou mal orthographié crée un **contexte fantôme** sans avertissement : les faits y sont écrits et ne
remontent plus jamais. Avec plusieurs clients réels, c'est le genre de dérive qui ne se voit
qu'après coup.

### T23. `secret_access` / `getSecretRef` : promis dans le plan, absent de bout en bout
Le type `SecretAccess = 'none' | 'refs_only' | 'value_on_request'` existe
(`packages/core/src/types.ts:23`), la colonne existe (`registry-schema.ts:108`), la policy est
stockable et modifiable (`registry.ts:460-489`, `memoria.ts:2528`). Mais la valeur est posée à `'none'`
à l'appairage (`memoria.ts:326` et `:337`) et **aucun `getSecretRef` n'existe nulle part** : aucune
route daemon, aucun outil MCP, aucun écran. Point ⚪ §9 de `PLAN-vs-REALISE.md`.

Le coffre stocke donc des secrets qu'aucun agent ne peut jamais demander, et la matrice de permissions
affiche une colonne qui ne pilote rien : un utilisateur peut croire avoir accordé un accès qui
n'existe pas. → faire, ou retirer la colonne.

### T24. Tests non discriminants, dépendants du poste, ou qui fuient sur le réseau
Les 1 091 tests verts rassurent moins qu'ils ne le devraient : plusieurs ne casseraient pas si le bug
revenait. C'est la classe de pannes « qui n'apparaissent jamais en CI » — et c'est ce qui mordra sur
la machine d'un ami.

- [ ] `daemon/test/lifecycle.test.ts` spawne le vrai `dist/bin.js` hors de portée de la garde
      anti-LLM-local (source des daemons orphelins, T12).
- [ ] `core/test/llm-profile-refresh.test.ts` émet un vrai `POST http://127.0.0.1:11434/api/chat`
      (trace mesurée).
- [ ] `daemon/test/sync-http.test.ts` fixe le port LAN **47733** au lieu du port 0.
- [x] ~~`cli/test/auto-import.test.ts` ne vérifiait que le suffixe du chemin du plist~~ → il refuse
      désormais tout chemin de machine dans le script et les modèles, et rejoue le lancement launchd
      avec un HOME inventé (T18).
- [ ] `daemon/test/killswitch-http.test.ts` vérifie le champ de réponse mais pas l'état en base.
- [ ] `daemon/test/recall-dormant-guard.test.ts` passerait même si le correctif était absent.
- [ ] `mcp/test/mcp.test.ts:445` lit des internes privés du SDK MCP (`_registeredTools`) : cassera à
      la prochaine montée de version.
- [ ] **Aucun test de composant React** (les tests web couvrent `api.ts` et des helpers purs) —
      jsdom / @testing-library avaient été écartés comme dépendance nouvelle. À rediscuter.

*(Points propres, à ne pas chercher : **zéro** `TODO` / `FIXME` dans tout le code source, et un seul
`describe.skipIf` — Keychain macOS, conditionnel légitime.)*

### T25. UI — P2 restants après la refonte
Après la refonte shadcn/ui du 28/08 (16 écrans migrés, 2 P0 mobiles corrigés, contrastes mesurés,
ancien CSS de 1 406 lignes supprimé), il reste :
- [ ] Recherche **au frappé** dans Mémoire (formulaire à soumission aujourd'hui).
- [ ] `humanError()` non appliqué partout — `Maintenance.tsx:60` affiche `err.message` brut, y compris
      un 401.
- [ ] Pas de piège de focus ni de verrou de défilement sur le menu hamburger (`App.tsx:125`).
- [ ] `CaptureModeSwitch` (`App.tsx:282`) garde la valeur optimiste si le daemon tombe.
- [ ] `fmtUsd` (`Settings.tsx:645`) suffixe « $ » en dur dans les 5 langues.
- [ ] Clés i18n mortes (`onboarding.agent.copied`, `patterns.service_unavailable`,
      `procedures.error_service`…).
- [ ] Actions d'audit `store_fact_dedup` et `grant_user_write_default` absentes de `KNOWN_ACTIONS` et
      des 5 catalogues → elles s'affichent **en brut** dans le Journal.
- [ ] Toast après action, bouton « Exporter maintenant », empty-states actionnables (Thèmes,
      Récurrences).
- [ ] **Écran Organisations & projets** (créer une org cliente, un projet, des scopes) : n'existe pas
      alors que la logique core est prête. Sans lui, toute structuration multi-clients passe par la
      CLI, ce que Rémi ne fera pas.

### T26. Textes personnels et français en dur dans l'interface livrée
Le dépôt et l'app sont publics (Apache-2.0, README anglais).
- [ ] `packages/web/src/messages/fr.ts` — `settings.sync.makeHubDesc` cite une machine personnelle
      nommée, en fr/en/es/pt (préexistant à la refonte).
- [ ] `apps/desktop/src-tauri/src/lib.rs` — les infobulles de la barre de menus sont **100 %
      françaises** (« Memoria — vérification… », « état inconnu : {e} », « démarrage échoué :
      {error} ») dans un produit annoncé en 5 langues.
- [ ] `scripts/install-memoria.sh` — l'en-tête et le message final citent des machines et des
      personnes par leur nom.

### T27. Dérive documentation ↔ code
- [x] **Corrigé le 28/08** : l'attribution des 18 alertes Dependabot à `main` (fausse — voir T17) ;
      le comptage « 28 commandes CLI » (27) ; « 5 écrans Essentiel + 11 Avancé » (3 groupes :
      5 + 4 + 7) ; « 980 tests » (1 091).
- [x] **Item périmé, retiré** : « commentaire d'en-tête de `packages/cli/src/commands/sync.ts` :
      sous-commande `peers` inexistante ». Vérifié — l'en-tête (l.1-11) liste
      `init-hub | invite | join | now | status | revoke | leave`, **sans `peers`** ; le mot n'apparaît
      dans le fichier que comme champ de `syncStatus` (l.32-38). Rien à faire.
- [x] **Item partiellement périmé** : le `--help` de `memoria doctor` a été mis à jour — il annonce
      désormais « stockage, moteur d'IA, activité, consommation des modèles »
      (`packages/cli/src/commands/doctor.ts:14`). Mais il **promet le moteur d'IA que le rapport ne
      contient pas** : c'est devenu la preuve n°3 de T5, pas un item séparé.
- [ ] Reste vrai : `onboarding.engine.ollamaHint` dit encore « Recommandé » pour Ollama alors que
      Réglages et Docs recommandent OpenAI.

### T28. Carte des souvenirs (demande du 08/11) — ✅ MVP fait le 13/11
**Fait le 13/11** : écran « Carte » (`packages/web/src/screens/MemoryMap.tsx`, canvas 2D sans dépendance),
routes `GET /v1/admin/memory_map`, `POST /v1/admin/memory_map/rebuild`, `GET /v1/admin/memory_map/links`,
moteur `packages/core/src/cognition/projection.ts` (composantes principales à 100 dimensions puis UMAP,
dans un worker thread) et `memory-map.ts` (cache `fact_projection`, migration 8). Tous les agents dans le
même espace, couleur par agent ou par catégorie, taille = rappels, survol, clic = voisins par le sens +
souvenirs reliés par une entité rare, recherche, curseur de temps, légende cliquable, clair/sombre,
5 langues, démo `ui:preview` sur données fictives. **Mesuré sur 4 460 souvenirs réels** : calcul en 12 à
120 s selon la charge, daemon jamais bloqué plus de 15 ms par le calcul ; 32 % des 10 vrais voisins
conservés (8 % avec la première variante, projection aléatoire à 32 dimensions).
**Reste** : placer un nouveau souvenir sans tout recalculer (aujourd'hui : recalcul auto au-delà de 5 %
de retard, bouton « Mettre à jour » sinon) ; nommer les amas (lié à T30) ; lien direct vers le souvenir
dans Mémoire ; les 1 025 vecteurs `nomic` de l'ancien modèle ne sont pas sur la carte.

Plan d'origine :
**Décision** : la ligne « Carte 3D UMAP hors périmètre » du 24/08 est levée le 08/11 par le propriétaire
du produit. Ordre : d'abord le chantier daemon de la semaine (import qui bloque, ticket #27), puis la carte.

**Mesuré le 08/11** : ~4 400 souvenirs actifs sur 3 agents, 100 % avec embeddings (OpenAI 1536 +
nomic 768) ; graphe d'entités bruité (83 % de `related_to` par co-occurrence ; entités les plus citées :
une date, « README », « thread », « Pour ») ; presque un thème par souvenir (71 thèmes sur 1 214 ont
≥ 3 faits sur la plus grosse base) ; un graphe circulaire SVG des thèmes existe déjà
(`packages/web/src/screens/Themes.tsx` → `ThemeRelations`, route `GET /v1/admin/topic_relations`,
`Memoria.topicRelations`). **Ne rien perdre de cet onglet Relations.**

**Choix** : position = sens (projection 2D des embeddings), pas les liens devinés ni les thèmes ; les fils
n'apparaissent qu'au survol, autour du souvenir regardé. Bibliothèque intégrée (pas un projet entier) :
`react-force-graph-2d` (Canvas, suffisant jusqu'à ~10 k points) ou `@cosmograph/cosmos` (GPU) si on
dépasse. Projection calculée côté daemon et mise en cache ; le navigateur ne fait qu'afficher.

**Plan MVP (1 jour)** :
- [ ] core : projection 2D des embeddings (`umap-js` sous Node) par instance, cache en table
      (`fact_projection` : fact_id, model, x, y, computed_at), recalcul incrémental (un nouveau fait est
      placé près de ses voisins sans tout recalculer) ;
- [ ] daemon : `GET /v1/admin/memory_map?instance=` → points `{id, x, y, label, category, topic_id,
      created_at, recall_count}` ; `GET /v1/admin/memory_map/links?fact=` → arêtes vers les voisins
      (entités partagées, même thème, relations typées ; jamais `related_to` seul) ;
- [ ] web : écran « Carte » (ou onglet dans Thèmes) : nuage de points, couleur = agent ou thème (ordre
      fixe, légende), taille = importance ou rappels, survol = fils + texte du souvenir, clic = ouvre le
      souvenir, filtres agent / thème / période, curseur temps (les souvenirs s'allument dans l'ordre
      d'apparition) ; clair/sombre suivant le système ; i18n 5 langues ;
- [ ] démo `ui:preview` : données fictives uniquement (dépôt public) ;
- [ ] tests : projection déterministe (graine fixe) sur un petit corpus, route sans `instance` → 400,
      rendu 0 / 1 / 5 000 points.

**Hors MVP** : 3D, animation de la simulation, édition des liens. **Effort** : M (1 jour).

### T29. Partage d'équipe (espace `org`) : jamais testé en réel, et aucun agent ne peut y écrire
**Mesuré le 08/11** : `memoria sync status` → synchro désactivée, rôle spoke, aucun hub, 0 pair. Les deux
Macs de l'équipe n'étaient pas joignables depuis ce poste (état Memoria inconnu, cf. T15). Le scope
`org` existe (« Mon organisation », `org_type = own_company`) avec **0 fait** ; une seule politique le
référence (`can_read = 1, can_write = 0`) ; l'outil MCP `memoria_store_fact` n'accepte que
`scope: private | user` → **aucun agent ne peut alimenter l'espace d'entreprise**.

**Besoin produit** : les agents des collègues (montage vidéo, publication d'apps) partagent les process
d'équipe via `org` ; l'espace `user` (personnel au propriétaire) ne doit jamais partir vers les machines
de l'équipe.
- [x] MCP + daemon : `scope: 'org'` accepté par `memoria_store_fact` ; écriture donnée à Claude Code et
      Codex par `[sharing] machine = "team"` (jamais OpenClaw) ; refus clair sinon ; join d'un Mac `team`
      dont les agents ont déjà ce droit testé (`packages/core/test/team-sync-junction.test.ts`, 16/11) ;
- [ ] écrans : « Partager à l'équipe » et filtre dans Tri, carte « Espace équipe » dans Partage ;
      « retirer du partage » ;
- [ ] écran Organisations & projets (cf. T25) ou au minimum une commande CLI pour créer l'org et poser
      les politiques ;
- [x] `allowed_scopes` par pair : un Mac d'équipe ne reçoit que `org` par défaut (jamais `user`), contrôlé
      côté hub à chaque requête ; tests d'isolation `packages/core/test/sync-isolation.test.ts` et
      `packages/daemon/test/sync-team.test.ts` (16/11) ;
- [ ] test réel à deux machines (même build, hub = le Mac toujours allumé) : **positif** = un fait `org`
      écrit par l'agent d'un collègue est rappelé ici ; **négatif** = un fait `user` du propriétaire
      n'apparaît pas chez le collègue ; consigner les timings et les obstacles (IP, pare-feu).

**Effort** : M (hors T15 incrément 6). Dépend de T15 pour le confort (découverte réseau).

---

### T30. Rappel « en 3 dimensions » : le moteur sait, la sortie oublie ; les faits déclarés ne sont reliés à rien
**Fait le 13/11 (première tranche)** : chaque item de rappel porte la raison du match (`matched_by`,
`via_entity`), son thème, ses entités, son statut (`contested`, `expiring`, `replaces`), sa confiance et,
sur demande, ses voisins ; options `cutoff` (arrêt sur décrochage, plancher 3), `format: 'blocks'`,
`preview` (aperçu sans toucher aux compteurs) ; `dropped` dit ce qui a été écarté et pourquoi.
MCP : `memoria_recall` enrichi (seuil 0,3 par défaut, `format: 'blocks'`), nouvel outil `memoria_brief`.
Adaptateur OpenClaw : raison et statut dans le bloc injecté quand ils apprennent quelque chose.
Cognition : déclenchée après `storeFact` et `shareFacts`, sérialisée, rattrapage par route admin et
commande CLI (heuristique par défaut), amas recalculés. Écran « Ce que voit l'IA » : une question, et
pour chaque agent ce qu'il reçoit (vue lisible + texte exact), route `POST /v1/admin/recall_preview`.
Corrigé au passage : le rappel pouvait ressortir par le graphe un fait dormant, supersédé ou `critical`
(fuite antérieure à T30) ; `total_found` ne compte plus les faits d'un autre client.
**Reste** : contre-vérification des zones « rappel » et « cognition » du second tour (non faite) ;
lancer le rattrapage sur les bases réelles (les faits déclarés n'ont pas encore d'entités ni de thème,
donc 0 bloc en pratique) ; nommer les amas ; afficher la même structure dans l'écran Mémoire et sur la
carte ; mesurer le seuil sur des requêtes réelles.
**Mesuré le 13/11 (soir), pourquoi les blocs restent vides** : les thèmes ne regroupent pas
(Claude Code : 893 thèmes pour 1 255 faits actifs, 48 thèmes de 3 faits ou plus) et leurs noms sont
souvent mauvais (« Claude », un sigle de client tronqué, un prénom collé à un mot sans rapport). Le rattachement des faits déclarés, lui, a
tourné au redémarrage : 0 fait actif sans thème, 1 123 sur 1 255 avec entités (211 par le LLM).
Prototype hors moteur (`proto-blocs`, 8 questions × 3 agents) : regrouper les items rappelés par
entité commune, en écartant les entités citées plus de 30 fois sur l'ensemble des bases (le
propriétaire, sa société, Claude…) et celles qui couvrent plus de 60 % des items. Résultat : 9 rappels
sur 24 forment un bloc, dont 5 pertinents (le logiciel de montage, le client pour la facturation, le
stockage réseau) et 4 qui regroupent du bruit (un outil interne). **Non branché** : à reprendre après le tri du
classement. **Cause principale du bruit** : les faits partagés `user` reviennent sur presque toutes
les questions (le plus rappelé l'a été 72 fois) ; usage et « chaleur » montent leur score jusqu'à
×1,6 (×2,6 avec le retour d'usage) : boucle d'auto-renforcement bornée mais visible. À mesurer avec
un jeu de requêtes réelles avant de toucher au score.

**Connexions aux autres assistants (recherche du 13/11)** : ChatGPT : voie sûre = import périodique de
l'export des conversations (rien ne sort du poste) ; le branchement direct passe par un tunnel et un
compte développeur. Grok : pas de serveur MCP local dans l'application ; API avec appel de fonctions
et relais local, ou connecteur distant avec tunnel (déconseillé pour des données privées).
OpenClaw : déjà branché (adaptateur).

**Fuites fermées le 13/11 (nuit)**, après deux contre-vérifications puis une vérification finale
(matrice de 18 états cachés × 5 requêtes × 5 réglages × 2 contextes, 0 fuite de contenu) :
- graphe : l'expansion ne lit plus `relations` ; elle va d'un fait lisible à un autre fait lisible
  par une entité commune, chaque fait traversé passant les mêmes filtres que le rappel (scope,
  client, sensibilité, expiration, supersession) ; entités citées par plus de 30 faits ignorées ;
  bornes 64 entités / 200 faits. 13,8 s → 0,4 ms sur 20 000 faits ; 1 à 4 ms sur les bases réelles ;
- thèmes : supprimés à l'oubli et au rejet en revue ; expiration normalisée en ISO (migration 23)
  et jugée par `Date.parse` ; index `fact_topics(topic_id)` (migration 22) ;
- graphe nettoyé à l'oubli et à chaque supersession (`detachFacts`, `onFactSuperseded` enfin
  appelé), `mention_count` décrémenté ; un original rendu par l'oubli de son remplaçant l'est dans
  toutes les bases (remplaçant partagé) ;
- cognition : faits critical exclus (et liens hérités purgés), rattrapage LLM arrêté après 3 échecs
  sans « brûler » les faits (compteur `llm_failures`, migration 24), libellés LLM seulement pour les
  faits du passage, pause respectée entre deux faits, CLI qui ne se rabat plus en local quand le
  daemon vit.
**Restes connus** : le bouton Pause de l'interface ne suspend pas la cognition ; `shareFacts` et la
synchro ne nettoient ni thèmes ni graphe ; `patterns.ts` ne filtre pas les faits critical ; une base
réelle a 100 faits dont `superseded_by` pointe vers un id absent (antérieur). Sur les bases réelles,
en rappel hybride, la plupart des voisins du graphe sont déjà trouvés par le sens ; les 0 à 4 qui
restent par question passent sans seuil mais le seuil par défaut les écarte (score du lien divisé
par deux) : à revoir avec le classement. Un agent dont la base parle peu d'un sujet (Merlin) reçoit
surtout des faits partagés : ses propres faits sont moins bien notés, ce n'est pas le budget.

**Demande du 08/11** : l'information doit arriver à l'agent structurée (sens, temps, confiance, liens entre
sujets), pas comme une liste plate ; l'agent doit pouvoir dire ce que ce format lui apporte.

**Mesuré le 08/11** :
- Le recall (`memoria.ts:869`) est bien hybride : FTS + vecteurs fusionnés RRF par DB, boost
  context-tree (projet → client → org), boost procédural, hot-tier/decay, expansion graphe 2 sauts /
  8 faits sans LLM. Mais `RecallItem` (`types.ts:339`) ne transporte que `content, category, score,
  created_at, origin, revision` : la **raison du match** (texte, sens, voisin de graphe, boost contexte),
  le **thème**, les **entités**, les **voisins** et les compteurs d'usage sont jetés à la sortie ; le
  MCP (`serve.ts:78`) arrondit et ne rajoute rien.
- Le rappel renvoie toujours 10 à 12 items quel que soit l'écart de score (meilleur à 0,79 → les 5
  derniers à ~0,15 sont du remplissage ; meilleur à 0,29 → même longueur).
- **Les faits déclarés ne sont pas reliés** : base Claude Code, 197/209 faits `manual` sans entité,
  209/209 sans thème ni cluster ; 43/43 faits partagés `user` sans entité ; clusters : seulement
  148 faits chez l'agent OpenClaw, 0 ailleurs. `storeFact` (`memoria.ts:650`) ne contient aucun appel
  à la cognition ; `processCognition` n'est déclenché qu'après une capture (`memoria.ts:1110`). Les
  faits les plus précieux (dits par le propriétaire) sont donc hors graphe et hors thèmes.
- Les faits importés ont tous un thème, mais ~1 thème par fait (T13/T28) : le thème ne groupe pas.

**À faire** :
- [ ] Rattacher les faits déclarés : déclencher la cognition (entités + thème + cluster) après
      `storeFact` et `shareFacts`, et un rattrapage (`memoria doctor --cognition` ou commande dédiée)
      pour l'existant ; vérifier que `processCognition` ramasse bien les faits `manual` (marqueur
      `fact_cognition`).
- [ ] `RecallItem` enrichi (rétro-compatible, champs optionnels) : `matched_by` (`text | meaning |
      graph:<entité> | context`), `topic` (id + libellé), `entities` (≤ 5 noms), `status`
      (`current | superseded | contested | expiring`), `trust` (origin + used_count + confidence),
      `links` (≤ 3 voisins : id + 60 caractères + type de lien).
- [ ] Sortie **groupée** (option `format: 'blocks'` sur `memoria_recall`, défaut inchangé) : blocs =
      cluster/thème, chacun avec titre, dernier état (fait le plus récent non supersédé), règles,
      décisions dans l'ordre du temps, puis les faits isolés ; un bloc « écarté » qui dit combien
      d'items ont été coupés et pourquoi.
- [ ] **Arrêt sur décrochage** : couper quand le score passe sous 40 % du meilleur (seuil réglable),
      plancher 3 items ; mesurer sur le benchmark que le rappel utile ne baisse pas.
- [ ] Outil `memoria_brief(subject)` = « où en est ce sujet » (demande §15 du 03/09) : règles,
      décisions chronologiques, questions ouvertes, personnes, dernière activité ; même moteur que
      les blocs.
- [ ] Afficher la même structure dans l'UI (écran Mémoire : pourquoi ce résultat) et dans la carte
      (T28) : les blocs = les amas.

**Effort** : M (1 jour pour l'enrichissement + l'arrêt sur décrochage + le rattachement ; 1 jour de plus
pour les blocs et `memoria_brief`). **Ordre proposé** : daemon (#27) → T28 → T30.

### T31. Veilleur : Memoria tombe en panne sans que personne le sache
**Constat du 16/11** : sur deux Mac du bureau, le daemon relancé par launchd bouclait en échec (verrou d'un
démarrage précédent, puis module natif compilé pour un autre Node). Les agents OpenClaw de ces Mac ont
tourné sans mémoire pendant une semaine sur l'un et un mois sur l'autre, sans aucun signal. launchd relance
un daemon qui plante, mais rien ne répare une panne qui revient à chaque démarrage, et rien ne prévient.
Le verrou périmé est corrigé dans le code (bootId) ; le reste ne l'est pas.

**Base existante** : `scripts/watchdog.sh` (ticket #27), lancé chaque minute par
`fr.primo-studio.memoria.watchdog`. Il sonde `/v1/health` et affiche une notification macOS après 3 échecs,
sans rien réparer. Il n'est installé que sur le poste du propriétaire, ni par `install-memoria.sh` ni par
`autostart on`. Sur un poste d'équipe, la notification s'afficherait d'ailleurs à l'utilisateur de ce poste,
pas au propriétaire. T31 part de ce script.

**Constat du 19/11** : sur l'un des deux postes, Memoria était **en pause** (`enabled = false` dans
`config.toml`, depuis le 12/10). `/v1/health` et le rappel répondaient 200, mais le rappel renvoyait
`disabled: true` et zéro résultat : l'agent n'avait aucune mémoire, et la vérification du 16/11, qui ne
regardait que le code 200, ne l'a pas vu. Sur ce même poste, `responsiveness` affichait des blocages de
plusieurs minutes alors que `/v1/health` répondait en quelques millisecondes : la mesure compte sans doute la
veille de la machine ou la mise en sommeil du process, et ferait sonner un veilleur pour rien.

- [ ] Vérification périodique (toutes les heures) de chaque poste : service chargé, process vivant,
      `/v1/health` qui répond, boucle d'échecs dans `memoria.err.log`, agents OpenClaw qui joignent le daemon.
- [ ] Un vrai rappel avec le jeton de chaque agent : alerte si `disabled: true` (pause) ou si zéro résultat
      sur une base qui a des faits. Un 200 ne prouve rien.
- [ ] `responsiveness` : ne pas compter la veille de la machine comme un blocage de la boucle.
- [ ] Réparation automatique des pannes connues, chacune journalisée :
      - verrou d'un ancien démarrage ;
      - module natif dont l'ABI ne correspond pas au Node du service (`npm rebuild better-sqlite3` avec CE Node) ;
      - plist disparu (`autostart on`) ;
      - Node du service supprimé ou changé.
- [ ] Alerte au propriétaire quand la réparation échoue, avec la cause en une phrase. Le canal reste à
      choisir.
- [ ] Vue de l'état de chaque poste depuis le hub, une fois la synchro en place.
- [ ] Tests : chaque panne connue simulée, réparée ou signalée, jamais silencieuse.

**Effort** : M. **Demandé le 16/11, à faire plus tard** (après le branchement des Mac).

### T32. Changer de compte ou d'organisation chez l'assistant : rien ne doit se perdre
**Demande du 17/11** : il arrive au propriétaire, et il peut arriver à l'équipe, de changer de compte ou
d'organisation dans Claude (et dans les autres assistants). C'est une raison d'être de Memoria : la mémoire
reste sur le poste, quel que soit le compte connecté. À vérifier au branchement des Mac.

Lu dans la configuration, sans essai réel :
- Claude Code : le serveur MCP `memoria` est déclaré au niveau global de `~/.claude.json` et lié à une
  **instance** Memoria (`serve --instance <id>`), pas au compte. Le compte connecté est un autre champ du
  même fichier.
- Codex : `[mcp_servers.memoria]` est dans `config.toml`, et la connexion au compte dans `auth.json`.
- Les conversations de Claude Code (`~/.claude/projects/*.jsonl`) restent sur le poste ; l'import
  automatique les lit quel que soit le compte.

À faire :
- [ ] Essai réel sur un poste : changer de compte puis d'organisation dans Claude Code. Le serveur
      `memoria` doit rester branché, le rappel marcher, et les conversations suivantes être importées dans
      la **même** instance. Même essai avec Codex.
- [ ] Les conversations tenues sur claude.ai (web, application de bureau) appartiennent au compte : Memoria
      ne les capte pas. Écrire un import de l'export de données claude.ai, sur le modèle de
      `import chatgpt` (`packages/core/src/migration/chatgpt-export.ts`).
- [ ] Les pages et documents publiés sur claude.ai appartiennent aussi au compte : garder dans Memoria
      ou en local l'essentiel de ce qui y est décidé, pas seulement le lien.
- [ ] Les connecteurs de claude.ai (messagerie, documents…) dépendent de l'organisation connectée :
      le dire dans la doc d'installation des postes d'équipe.

**Effort** : S pour l'essai, M pour l'import claude.ai.

## ⛔ Hors périmètre (Rémi, 24/08 ; amendé le 08/11)
~~Carte 3D UMAP~~ (levée le 08/11 par le propriétaire du produit → **T28**, à faire après le chantier
daemon), continuous-learning OpenClaw (`llm_output`), **et toute nouvelle feature avant la
distribution** (T28 est l'exception décidée le 08/11).

## ✅ Fait (résumé — détail dans STATUS.md et les journaux)
Fondation V3, 24 couches cognitives, recall hybride sqlite-vec + graphe, capture WAL-first, redaction
+ Keychain/AES, review-first, pairing, partage gouverné + écriture directe dans `user`, 16 écrans UI
en 5 langues **refondus sur shadcn/ui**, 12 outils MCP, 27 commandes CLI, adaptateur OpenClaw,
synchro hub-and-spoke incréments 1-5, Personnes, install 1 commande, `memoria update`, onboarding
moteur, détection/connexion/import d'agents, consommation par modèle + journal cloud, launchd d'abord,
icône M, app signée, import auto launchd, `fact_cognition`, index vectoriel (dims, modèle).
Import des mémoires : Merlin (3 515 faits + graphe), transcripts Claude Code/Codex (1 523 fichiers le
27/08), quarantaine triée le 24/08 (re-remplie depuis, cf. T14).

## Pièges connus
- bm25 NON comparable entre DB → scoring fan-out = couverture de requête (`content.ts searchFacts`).
  Ne pas « simplifier ».
- FTS5 : maintenance par TRIGGERS uniquement (pas de rebuild manuel sans rowid).
- Embeddings : `model` + `dimensions` obligatoires, comparaison inter-dim interdite (cosine throw) ;
  index nommé `(dims, modèle)`.
- Mode JSON Ollama : demander un OBJET `{"facts":[...]}`, pas un tableau nu (petits modèles).
- Le daemon pointe sur le build du dépôt : `memoria stop && memoria start` après un rebuild ; vérifier
  `built_sha` dans `GET /v1/health` (la route `version` lit le dépôt, pas le build).
- `autostart on` puis `start` : `start` passe par launchd (kickstart) — ne pas spawner à la main.
- ⚠️ Le label launchd `fr.primo-studio.memoria` est une **constante** et `launchctl bootout` est scopé
  à l'**UID**, pas à `$HOME` : on ne peut PAS tester le chemin autostart dans un HOME temporaire sans
  couper le service de production. Voir T8.
- Migration : toujours `.backup` (snapshot cohérent) côté source, jamais toucher l'original.
- `db_registry` stocke des chemins **absolus** : copier un `storage_root` et l'ouvrir fait travailler
  sur les bases **d'origine**. Voir T9/T11.
- Plusieurs machines, deux copies du dépôt par machine, logs trompeurs : `PASSATION-2026-08-04.md` § 4.
- Commandes qui n'existent PAS (docs anciennes) : `memoria connect` / `disconnect`, `npx @memoria/web`.
- Clés i18n en double après une fusion par union → le build Vite échoue sur « Duplicate key ».
  Toujours dédoublonner après une union de catalogues.
