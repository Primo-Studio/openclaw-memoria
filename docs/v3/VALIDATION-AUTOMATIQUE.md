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
