#!/bin/bash
# Import automatique des conversations Claude Code + Codex dans Memoria.
# Lancé périodiquement par launchd (voir fr.primo-studio.memoria.autoimport.plist).
# Les souvenirs extraits arrivent DORMANTS → à valider dans l'écran Revue.
# Option MEMORIA_AUTO_VALIDATE=1 (pour qui n'a pas le temps de valider) : après
# l'import, tri des nouveaux souvenirs puis validation automatique des durables,
# importants et compréhensibles seuls (`memoria triage auto-validate`).
# Idempotent : seules les NOUVELLES fenêtres de conversation sont analysées.
#
# `auto-import.sh --check` affiche les chemins retenus (node, dépôt, CLI,
# données, journal) et s'arrête, sans rien écrire ni rien importer : pour
# vérifier une installation, ou comprendre pourquoi un passage n'a rien fait.
set -u

# Aucun chemin propre à une machine : sans variable, le dépôt est celui où vit
# ce script, les données et le journal sont sous $HOME, et node est cherché
# (find_node). C'est ce qui permet de lancer le script tel quel depuis
# n'importe quel clone, y compris sous launchd, dont le PATH
# (/usr/bin:/bin:/usr/sbin:/sbin) ne contient jamais node.
# Tout reste surchargeable par l'environnement : c'est aussi ce qui rend le
# script TESTABLE sans daemon réel ni ~/.memoria.
#   MEMORIA_NODE      binaire node          MEMORIA_REPO_DIR  dépôt (CLI construite)
#   MEMORIA_CLI       bin.js de la CLI      MEMORIA_HOME      dossier de données, si config.toml n'en dit rien
#   MEMORIA_AUTO_IMPORT_LOG  journal
#   MEMORIA_AUTO_IMPORT_POLL_S      sonde « import en cours ? » toutes les N s (défaut 10)
#   MEMORIA_AUTO_IMPORT_MAX_WAIT_S  attente max d'un import concurrent (défaut 7200 = 2 h)
#   MEMORIA_AUTO_VALIDATE           1 = tri + validation automatiques après l'import (défaut 0)
#   MEMORIA_AUTO_TRIAGE_MAX         souvenirs triés par passage (défaut 2000)
#   MEMORIA_AUTO_TRIAGE_MAX_COST    plafond de dépense du tri en $ (défaut 0.05 : un abonnement
#                                   coûte 0, une clé payante de secours s'arrête aussitôt)
#   MEMORIA_AUTO_VALIDATE_MAX       souvenirs validés par passage (défaut 500)
#   MEMORIA_AUTO_VALIDATE_IDS_DIR   dossier des listes d'ids validés, une par jour (trace pour
#                                   annuler ; défaut : validation-auto/ à côté du journal)
#   MEMORIA_AUTO_SUIVI_DAYS         suivi des dossiers : éphémères relus sur N jours (défaut 45) ;
#                                   la passe et sa validation ne font rien tant que
#                                   [triage] suivi_jours est absent ou 0 dans config.toml
#   MEMORIA_AUTO_SUIVI_MAX_CALLS    appels au modèle par passage du suivi (défaut 30)
#   MEMORIA_AUTO_SUIVI_MAX          souvenirs de suivi validés par passage (défaut 200)

# Node 20 ou plus, exécutable. Un vieux node traîne parfois dans /usr/local/bin.
node_ok() {
  [ -n "$1" ] && [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1
}

# Le node du service Memoria : premier argument de son fichier launchd (écrit
# par `memoria autostart on` avec le chemin ABSOLU du node qui l'a lancé).
# Lu avec sed et non plutil : même lecture partout, sans dépendre de la
# version de macOS.
service_node() {
  local plist="$HOME/Library/LaunchAgents/fr.primo-studio.memoria.plist"
  [ -f "$plist" ] || return 0
  sed -n '/<key>ProgramArguments<\/key>/,/<\/array>/s:.*<string>\(.*\)</string>.*:\1:p' "$plist" | head -1 |
    sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'
}

# Repli noté par l'installateur dans le raccourci `memoria` (node du moment de
# l'installation).
shortcut_node() {
  local shortcut="${MEMORIA_BIN_DIR:-$HOME/.local/bin}/memoria"
  [ -f "$shortcut" ] || return 0
  sed -n 's/^MEMORIA_NODE_FALLBACK="\(.*\)"$/\1/p' "$shortcut" | head -1
}

# Node qui fera tourner la CLI, du plus sûr au plus opportuniste :
#  1. MEMORIA_NODE, pris tel quel (choix explicite) ;
#  2. le node du service Memoria : celui qui a installé les dépendances natives
#     (better-sqlite3), donc le seul dont on sait qu'il les charge ;
#  3. le node du PATH (lancement depuis un Terminal) ;
#  4. le repli du raccourci `memoria` ;
#  5. Homebrew, /usr/local, puis la version nvm la plus récente.
find_node() {
  if [ -n "${MEMORIA_NODE:-}" ]; then
    printf '%s' "$MEMORIA_NODE"
    return 0
  fi
  local c
  for c in "$(service_node)" "$(command -v node 2>/dev/null || true)" "$(shortcut_node)" \
    /opt/homebrew/bin/node /usr/local/bin/node; do
    if node_ok "$c"; then
      printf '%s' "$c"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    for c in $(ls -1 "$HOME/.nvm/versions/node" | sort -V -r); do
      if node_ok "$HOME/.nvm/versions/node/$c/bin/node"; then
        printf '%s' "$HOME/.nvm/versions/node/$c/bin/node"
        return 0
      fi
    done
  fi
  return 1
}

NODE="$(find_node || true)"
# Racine du dépôt = dossier parent de scripts/, où vit ce script.
ROOT="${MEMORIA_REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd -P)}"
CLI="${MEMORIA_CLI:-$ROOT/packages/cli/dist/bin.js}"
# Dossier des données, dans le même ordre que Memoria (packages/core/src/config.ts) :
# storage_path de config.toml, puis MEMORIA_HOME, puis le défaut. En dur, ce
# chemin restait sur l'ancien dossier après un `memoria move`. Seul le début du
# fichier compte (avant la première [section]). Même fonction dans auto-import.sh,
# watchdog.sh et install-memoria.sh, qui doivent chacun marcher seuls.
memoria_data_dir() {
  dir=""
  if [ -f "$HOME/.memoria/config.toml" ]; then
    dir="$(sed -n -e '/^[[:space:]]*\[/q' \
      -e 's/^[[:space:]]*storage_path[[:space:]]*=[[:space:]]*"\(.*\)"[[:space:]]*\(#[^"]*\)\{0,1\}$/\1/p' \
      -e "s/^[[:space:]]*storage_path[[:space:]]*=[[:space:]]*'\(.*\)'[[:space:]]*\(#[^']*\)\{0,1\}\$/\1/p" \
      "$HOME/.memoria/config.toml" | head -1 | sed -e 's/\\\(["\\]\)/\1/g')"
  fi
  dir="${dir:-${MEMORIA_HOME:-$HOME/.memoria/data}}"
  # « ~ » entre guillemets n'est pas développé par le shell.
  case "$dir" in "~/"*) dir="$HOME/${dir#??}" ;; esac
  printf '%s' "$dir"
}
DATA="$(memoria_data_dir)"
LOG="${MEMORIA_AUTO_IMPORT_LOG:-$HOME/.memoria/auto-import.log}"
POLL_S="${MEMORIA_AUTO_IMPORT_POLL_S:-10}"
MAX_WAIT_S="${MEMORIA_AUTO_IMPORT_MAX_WAIT_S:-7200}"
DAEMON_JSON="$DATA/daemon.json"
AUTO_VALIDATE="${MEMORIA_AUTO_VALIDATE:-0}"
TRIAGE_MAX="${MEMORIA_AUTO_TRIAGE_MAX:-2000}"
TRIAGE_MAX_COST="${MEMORIA_AUTO_TRIAGE_MAX_COST:-0.05}"
VALIDATE_MAX="${MEMORIA_AUTO_VALIDATE_MAX:-500}"
SUIVI_DAYS="${MEMORIA_AUTO_SUIVI_DAYS:-45}"
SUIVI_MAX_CALLS="${MEMORIA_AUTO_SUIVI_MAX_CALLS:-30}"
SUIVI_MAX="${MEMORIA_AUTO_SUIVI_MAX:-200}"
IDS_DIR="${MEMORIA_AUTO_VALIDATE_IDS_DIR:-$(dirname "$LOG")/validation-auto}"

if [ "${1:-}" = "--check" ]; then
  echo "node    : ${NODE:-INTROUVABLE (Node 20 ou plus ; préciser MEMORIA_NODE)}"
  echo "dépôt   : $ROOT"
  echo "CLI     : $CLI$([ -f "$CLI" ] || echo ' (ABSENTE : lancer npm run build dans le dépôt)')"
  echo "données : $DATA$([ -f "$DAEMON_JSON" ] || echo ' (daemon.json absent : Memoria ne tourne pas)')"
  echo "journal : $LOG"
  [ -n "$NODE" ] && [ -f "$CLI" ]
  exit $?
fi

# Option : passer N (fenêtres max par fichier, transmis en --max-windows N) en 1er
# argument NU pour limiter le coût — ex. « auto-import.sh 1 » (test). Pas « --max-windows ».
MAXW="${1:-}"

mkdir -p "$(dirname "$LOG")" 2>/dev/null
log() { echo "$*" >> "$LOG"; }

log "=== auto-import $(date) ==="

if [ ! -f "$DAEMON_JSON" ]; then
  log "daemon.json absent — Memoria ne tourne pas, on saute."
  exit 0
fi

# Sans node ou sans CLI, rien ne peut marcher : le dire dans le journal plutôt
# que d'échouer en silence à chaque passage.
if [ -z "$NODE" ]; then
  log "node introuvable (Node 20 ou plus) : ni MEMORIA_NODE, ni service Memoria, ni PATH, ni emplacement habituel. Préciser MEMORIA_NODE dans le fichier de lancement."
  exit 1
fi
if [ ! -f "$CLI" ]; then
  log "CLI Memoria introuvable ($CLI) : lancer « npm run build » dans $ROOT, ou préciser MEMORIA_REPO_DIR."
  exit 1
fi

# Découvre les instances claude-code + codex (non révoquées) via l'API locale.
IDS=$(DAEMON_JSON="$DAEMON_JSON" "$NODE" -e '
const fs=require("fs"),http=require("http");
const d=JSON.parse(fs.readFileSync(process.env.DAEMON_JSON));
http.get({host:"127.0.0.1",port:d.port,path:"/v1/admin/agents",headers:{Authorization:"Bearer "+d.admin_token}},x=>{let b="";x.on("data",c=>b+=c);x.on("end",()=>{try{const j=JSON.parse(b);const ids=(j.agents||j).filter(a=>["claude-code","codex"].includes(a.assistant_type)&&!a.instance.revoked_at).map(a=>a.instance.id);process.stdout.write(ids.join(" "))}catch(e){}})}).on("error",()=>{});
' 2>>"$LOG")

if [ -z "$IDS" ]; then
  log "aucune instance claude-code/codex trouvée."
  exit 0
fi

# État du job d'import du daemon : running / idle / done / error / interrupted,
# ou « unknown » si l'API ne répond pas (5 s) — on ne bloque jamais là-dessus.
import_state() {
  DAEMON_JSON="$DAEMON_JSON" "$NODE" -e '
const fs=require("fs"),http=require("http");
const d=JSON.parse(fs.readFileSync(process.env.DAEMON_JSON));
let done=false;const say=s=>{if(!done){done=true;process.stdout.write(s)}};
const req=http.get({host:"127.0.0.1",port:d.port,path:"/v1/admin/import_status",headers:{Authorization:"Bearer "+d.admin_token},timeout:5000},x=>{let b="";x.on("data",c=>b+=c);x.on("end",()=>{try{say(String(JSON.parse(b).state||"unknown"))}catch(e){say("unknown")}})});
req.on("error",()=>say("unknown"));
req.on("timeout",()=>{say("unknown");req.destroy()});
' 2>>"$LOG"
}

# Un seul job d'import à la fois dans le daemon (409 sinon) : le job de
# l'instance précédente — ou un import lancé depuis l'UI — peut durer des
# heures. On attend sa fin (sonde toutes les POLL_S s) plutôt que d'échouer.
# Retourne 1 si toujours occupé après MAX_WAIT_S s.
wait_import_free() {
  local waited=0 state
  state=$(import_state)
  if [ "$state" != "running" ]; then
    return 0
  fi
  log "un import est déjà en cours dans le daemon — on attend sa fin (sonde toutes les ${POLL_S} s, plafond ${MAX_WAIT_S} s)…"
  while [ "$state" = "running" ]; do
    if [ "$waited" -ge "$MAX_WAIT_S" ]; then
      log "toujours en cours après ${waited} s — on n'insiste pas pour ce passage."
      return 1
    fi
    sleep "$POLL_S"
    waited=$((waited + POLL_S))
    state=$(import_state)
  done
  log "import précédent terminé (${state}) après ~${waited} s — on enchaîne."
  return 0
}

for INST in $IDS; do
  if ! wait_import_free; then
    log "import $INST sauté (daemon occupé) — prochain passage."
    continue
  fi
  log "-- import $INST $( [ -n "$MAXW" ] && echo "(max-windows $MAXW)" ) --"
  if [ -n "$MAXW" ]; then
    "$NODE" "$CLI" import --instance "$INST" --transcripts --max-windows "$MAXW" >> "$LOG" 2>&1 || log "import $INST échoué"
  else
    "$NODE" "$CLI" import --instance "$INST" --transcripts >> "$LOG" 2>&1 || log "import $INST échoué"
  fi
done

# Tri puis validation automatiques : après TOUS les imports (un tri pendant un
# import lirait des souvenirs à moitié écrits), jamais pendant un autre import.
if [ "$AUTO_VALIDATE" = "1" ]; then
  if wait_import_free; then
    log "-- tri automatique (au plus $TRIAGE_MAX souvenirs, plafond $TRIAGE_MAX_COST \$) --"
    "$NODE" "$CLI" triage run --max-facts "$TRIAGE_MAX" --max-cost "$TRIAGE_MAX_COST" >> "$LOG" 2>&1 || log "tri automatique échoué"
    # Suivi des dossiers : APRÈS le tri (qui marque déjà les nouveaux éphémères)
    # et AVANT la validation (qui valide les marques de ce cycle). Rattrapage
    # des éphémères triés avant le suivi, plafonné en appels ; la commande suit
    # la passe jusqu'à sa fin. Sans [triage] suivi_jours : rien n'est envoyé.
    log "-- suivi des dossiers (éphémères de $SUIVI_DAYS jours, au plus $SUIVI_MAX_CALLS appels) --"
    "$NODE" "$CLI" triage run --suivi-depuis "$SUIVI_DAYS" --max-calls "$SUIVI_MAX_CALLS" --max-cost "$TRIAGE_MAX_COST" >> "$LOG" 2>&1 || log "suivi des dossiers échoué"
    log "-- validation automatique (au plus $VALIDATE_MAX souvenirs, suivi $SUIVI_MAX) --"
    "$NODE" "$CLI" triage auto-validate --max "$VALIDATE_MAX" --ids-log "$IDS_DIR/auto-$(date +%Y-%m-%d).ids" \
      --max-suivi "$SUIVI_MAX" --suivi-ids-log "$IDS_DIR/suivi-$(date +%Y-%m-%d).ids" >> "$LOG" 2>&1 || log "validation automatique échouée"
  else
    log "tri et validation automatiques sautés (daemon occupé) — prochain passage."
  fi
fi

log "=== fin $(date) ==="
