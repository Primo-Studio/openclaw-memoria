# Validation automatique des souvenirs

Les souvenirs tirés des conversations arrivent **en attente** (dormants) : ils ne servent au rappel
qu'une fois validés dans l'écran Revue. Qui n'a pas le temps de valider à la main laisse dormir presque
toute sa mémoire. Constat du 9/12 sur un poste : environ 93 000 souvenirs en attente pour 1 500 validés.

## La règle (`memoria triage auto-validate`)

Elle ne valide que des souvenirs **déjà triés** (`memoria triage run`), **compréhensibles seuls**
(`autonome`), ni sensibles, ni marqués faux, ni passagers (`ephemere`), et ne partage rien :

| Importance | Genres validés |
|---|---|
| 3 (essentiel) | décision, process, préférence, leçon, savoir, idée, style |
| 2 (utile) | les mêmes **sauf les décisions**, et sans la rubrique `rh` |

Les décisions d'importance 2 sont souvent liées à un chantier précis et vite périmées : c'est ce qu'a
montré un échantillon tiré au hasard. À l'importance 2, la rubrique `rh` laisse aussi passer des
remarques sur des personnes nommées, qui n'ont rien à faire au rappel d'un agent. Les règles RH
d'importance 3 passent, elles. Les faits bruts (`fait`) et les dates (`chronologie`) restent à la
Revue.

Les plus importants passent en premier, et chaque lancement a un plafond (`--max`, 500 par défaut). Les
redites sont fondues dans leur représentant, comme avec le bouton « Valider ».

La règle est `AUTO_VALIDATE_RULES`, dans `packages/cli/src/commands/triage.ts`.

## Chaque nuit (`scripts/auto-import.sh`)

Avec `MEMORIA_AUTO_VALIDATE=1` (variable du job launchd), un passage enchaîne trois étapes :

1. l'import des conversations ;
2. le tri des nouveaux souvenirs (`MEMORIA_AUTO_TRIAGE_MAX`, 2 000 par défaut) ;
3. la validation automatique (`MEMORIA_AUTO_VALIDATE_MAX`, 500 par défaut). Les ids validés
   s'ajoutent à `validation-auto/auto-AAAA-MM-JJ.ids`, à côté du journal
   (`MEMORIA_AUTO_VALIDATE_IDS_DIR`).

Le tri a un plafond de dépense de 0,05 $ (`MEMORIA_AUTO_TRIAGE_MAX_COST`). Sur un abonnement, le tri ne
coûte rien. Avec une clé payante de secours, il s'arrête aussitôt. Rien ne tourne pendant un autre
import. Par défaut, l'option est coupée.

### L'activer

Import automatique pas encore installé, ou fichier jamais modifié à la main :

```sh
MEMORIA_AUTO_VALIDATE=1 sh ~/openclaw-memoria/scripts/install-launch-agents.sh --force
```

`--force` réécrit **tout** le fichier de lancement à partir du modèle, qui ne porte que
`MEMORIA_AUTO_VALIDATE`. Une variable ajoutée à la main (`MEMORIA_AUTO_VALIDATE_MAX`,
`MEMORIA_AUTO_TRIAGE_MAX`…) est donc perdue ; le script la nomme, avec sa valeur, avant de la retirer.
Pour un fichier déjà réglé à la main, changer seulement cette variable, puis recharger la tâche :

```sh
F=~/Library/LaunchAgents/fr.primo-studio.memoria.autoimport.plist
plutil -replace EnvironmentVariables.MEMORIA_AUTO_VALIDATE -string 1 "$F"
launchctl bootout gui/$(id -u)/fr.primo-studio.memoria.autoimport; sleep 2
launchctl bootstrap gui/$(id -u) "$F"
launchctl print gui/$(id -u)/fr.primo-studio.memoria.autoimport >/dev/null && echo "chargé"
```

Si la dernière ligne n'affiche pas « chargé », ou si `bootstrap` répond « 5: Input/output error »,
launchd n'avait pas encore libéré la tâche : attendre quelques secondes et relancer les deux dernières
lignes.

Une autre variable s'ajoute de la même façon (`plutil -insert EnvironmentVariables.<NOM> -string
<valeur> "$F"`, ou `-replace` si elle existe déjà).

## Plafond d'appels LLM de la cognition

Un souvenir validé rejoint le graphe : entités et relations, avec un appel au LLM par souvenir. Mesure
du 9/12 avec `codex` : 150 souvenirs validés ont donné environ 150 appels, au rythme d'environ 9 par
minute. Valider 24 000 souvenirs d'un coup aurait donc demandé environ 24 000 appels : une quarantaine
d'heures et une grosse part de la réserve hebdomadaire de l'abonnement.

Depuis, un passage **ordinaire** envoie au plus `COGNITION_LLM_PER_PASS` souvenirs au LLM (100).
`Memoria.cognitionLlmPerPass` permet de le régler. Au-delà, le souvenir est relié par l'heuristique
locale et marqué `backfill`, comme après un rattrapage heuristique : aucun passage ne le renvoie ensuite
au LLM. Le rattrapage LLM demandé (`maxFacts`) n'est pas concerné.

## Revenir en arrière

L'audit de la validation ne garde qu'une empreinte des ids. La trace, ce sont donc les listes d'ids :
`--ids-log <fichier>` (la promotion les rend avec `return_ids: true`). Chaque passage de nuit écrit la
sienne.

Avant une validation en masse lancée à la main, faire aussi une copie de la base
(`sqlite3 memory.sqlite ".backup copie.sqlite"`, jamais un `cp` pendant que le daemon écrit).

## Suivi des dossiers (`[triage] suivi_jours`)

Un souvenir passager (`ephemere`) qui dit où en est un dossier du propriétaire (tâche à faire,
échéance, réponse attendue, emplacement d'un document, décision en attente) n'était jamais validé :
la règle écarte tous les passagers. Le suivi des dossiers les rend visibles **pour un temps borné**.

**Réglage.** `[triage] suivi_jours` dans config.toml, en jours. Absent ou 0 : tout est éteint, rien
n'est envoyé ni validé. Exemple : `suivi_jours = 60`. Ce réglage est relu dans le fichier à chaque passe
et à chaque validation du suivi : un changement prend effet tout de suite, sans redémarrer le daemon
(les autres réglages de `[triage]` ne sont lus qu'au démarrage). Fichier illisible : suivi éteint.

**Marquage, sans appel de plus.** Le tri (`tri-v4`) donne au modèle la date de chaque conversation et
lui demande, pour un passager seulement, `suivi` (`dossier` ou `clos`), `dossier` (2 à 6 mots) et
`echeance` (AAAA-MM-JJ). Les passagers triés avant `tri-v4` sont relus une fois par une passe de
rattrapage : `memoria triage run --suivi-depuis 45 --max-calls 30`. Elle ne lit que la base privée
d'un agent (jamais l'espace `user`, l'espace d'équipe ni un agent OpenClaw), n'envoie aucun texte
sensible (hors catégories autorisées par `sensitive_allow` ; avec `[llm] sensitive_gate = true`, rien
de ce que la garde refuserait), ne rappelle au modèle aucun libellé de dossier sensible, masque les
secrets, n'utilise que le moteur principal épinglé et s'arrête dès que la réserve de l'abonnement est
atteinte, sans rien marquer. Si ce moteur était indisponible au démarrage du daemon (seul le secours
répond), la passe est sautée sans aucun appel, jusqu'au redémarrage. Trois échecs d'affilée (appel en
échec, ou réponse encore illisible après son renvoi) arrêtent la passe ; une réponse illisible ne marque
le lot `echec` que si le format a marché ailleurs dans le passage. Une ligne lue porte `suivi_version` :
un second passage ne fait aucun appel. Le bilan dit quel moteur a répondu.

**Validation.** `memoria triage auto-validate` valide le suivi à part, après les règles, avec son
propre plafond (`--max-suivi`, 200 par défaut) et sa trace (`--suivi-ids-log`). Pour chaque souvenir :

- expiration = date de la conversation + `suivi_jours`, ramenée à l'échéance + 14 jours si elle tombe
  avant (une échéance antérieure à la conversation est ignorée) ; un `clos` vit 7 jours ;
- une expiration déjà passée laisse le souvenir en attente (compté, il ne bloque pas les suivants) ;
- un état plus récent du même dossier ramène l'ancien à sa date + 14 jours (+ 3 jours si le récent dit
  le dossier clos), dans les deux sens, même quand le récent n'est pas validé lui-même (un `clos` trop
  ancien pour être validé suffit à raccourcir l'état ouvert, ou à l'empêcher d'être validé) ; deux états
  d'une même conversation sont départagés par l'ordre d'import (fenêtres extraites dans l'ordre de la
  conversation ; une fenêtre reprise après un échec passe après) ; rien n'est supersédé, et un souvenir
  validé autrement (déclaré par un agent, validé à la main) n'est jamais raccourci ;
- le texte reçoit un préfixe daté : `[suivi AAAA-MM-JJ · <dossier> · échéance AAAA-MM-JJ] ` ; un libellé
  de dossier sensible pour la base n'y entre pas (il ne sert qu'à relier les états), et le texte final
  est relu par le filtre sensible ;
- un reclassement (`triage run --reclassify`) ne touche jamais un souvenir validé par le suivi ;
- aucun appel de graphe (marqueur de cognition `backfill`), aucun thème : un thème perd son nom dès
  qu'un de ses souvenirs expire ;
- jamais partagé.

**Chaque nuit.** `scripts/auto-import.sh` enchaîne tri, suivi (`MEMORIA_AUTO_SUIVI_DAYS`, 45 ;
`MEMORIA_AUTO_SUIVI_MAX_CALLS`, 30) et validation (`MEMORIA_AUTO_SUIVI_MAX`, 200). Les ids validés par
le suivi s'ajoutent à `validation-auto/suivi-AAAA-MM-JJ.ids`. Tant que le daemon n'a pas été redémarré
après la mise à jour, la CLI le voit trop ancien : elle annule le tri qu'il lance à la place du suivi
(borné à un souvenir) et écrit « daemon trop ancien, suivi sauté » ; la validation du suivi est sautée
de la même façon.

**Date d'une conversation.** C'est le premier horodatage du fichier de transcription : pour une session
ouverte plusieurs jours, la date de son début. Le préfixe, l'échéance calculée par le modèle (« jeudi »)
et l'expiration en partent ; un `clos` d'une longue session peut donc expirer plus tôt que prévu.

**Revenir en arrière.**

1. `suivi_jours = 0` (ou la clé retirée) arrête la passe et la validation du suivi, tout de suite :
   la clé est relue dans config.toml à chaque appel, aucun redémarrage n'est nécessaire.
2. Pour faire expirer tout de suite ce qui a été validé : daemon arrêté, copie de la base faite
   (`.backup`), puis, avec les ids des fichiers `suivi-*.ids` :
   `UPDATE facts SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (SELECT value FROM json_each(:ids)) AND id IN (SELECT fact_id FROM fact_triage WHERE suivi IS NOT NULL);`
3. Les colonnes de la migration 83 sont nullables et l'ancien code les ignore : revenir à une version
   antérieure ne demande aucune migration inverse. Les thèmes ne sont pas touchés.
