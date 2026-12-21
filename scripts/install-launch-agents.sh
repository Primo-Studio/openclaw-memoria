#!/bin/sh
# Met en place, sur macOS, l'import automatique des conversations (toutes les
# 6 h, scripts/auto-import.sh) et la surveillance du service (chaque minute,
# scripts/watchdog.sh), à partir des modèles
# scripts/fr.primo-studio.memoria.{autoimport,watchdog}.plist.
# Sets up, on macOS, the automatic import of conversations (every 6 hours) and
# the service watchdog (every minute) from the two templates above.
#
#   sh ~/openclaw-memoria/scripts/install-launch-agents.sh
#   MEMORIA_AUTO_VALIDATE=1 sh ~/openclaw-memoria/scripts/install-launch-agents.sh
#       (en plus : tri puis validation automatique après chaque import)
#
# Options : --no-load  écrit les fichiers sans les charger dans launchd
#           --force    remplace des fichiers déjà installés qui diffèrent, EN
#                      ENTIER : une variable ajoutée à la main est perdue (le
#                      script la nomme, avec sa valeur, avant de la retirer)
#
# Pourquoi des modèles : launchd ne développe ni $HOME ni ~, les chemins d'un
# fichier de lancement doivent être absolus. Les fichiers versionnés ne
# contiennent donc que des repères (__MEMORIA_REPO_DIR__, __HOME__…), remplis
# ici avec les chemins de CETTE machine.
#
# Un fichier déjà installé qui diffère du modèle rempli est GARDÉ tel quel sans
# --force : on ne réécrit pas en silence un réglage fait à la main (une
# variable d'environnement ajoutée, un autre rythme). Un fichier identique
# déjà chargé n'est ni réécrit ni rechargé : relancer le script ne coupe pas
# un import en cours.
#
# Chargement : bootout, attente que launchd libère le nom, deux essais de
# bootstrap, puis vérification par `launchctl print`. Une tâche qui ne se
# charge pas n'empêche pas l'autre ; le script sort alors en erreur avec la
# commande à lancer à la main.
#
# Variables (surtout pour les tests, qui ne doivent jamais toucher launchd) :
#   MEMORIA_LAUNCH_AGENTS_DIR  dossier des fichiers (défaut ~/Library/LaunchAgents)
#   MEMORIA_LAUNCHCTL          commande launchctl (défaut launchctl)
#   MEMORIA_AUTO_VALIDATE      0 (défaut) ou 1, recopié dans le fichier de l'import
set -eu

case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  fr*) LANG_FR=1 ;;
  *) LANG_FR=0 ;;
esac
t() { if [ "$LANG_FR" = 1 ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
say()  { printf '\033[1;36m▸ %s\033[0m\n' "$1"; }
warn() { printf '\033[1;33m⚠ %s\033[0m\n' "$1"; }
err()  { printf '\033[1;31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

# Racine du dépôt = dossier parent de scripts/, où vit ce script.
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
AGENTS_DIR="${MEMORIA_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
LAUNCHCTL="${MEMORIA_LAUNCHCTL:-launchctl}"
AUTO_VALIDATE="${MEMORIA_AUTO_VALIDATE:-0}"
LOAD=1
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --no-load) LOAD=0 ;;
    --force) FORCE=1 ;;
    *) err "$(t "Option inconnue : $arg (possibles : --no-load, --force)" "Unknown option: $arg (possible: --no-load, --force)")" ;;
  esac
done

[ "$(uname -s)" = Darwin ] || err "$(t "macOS seulement : ces fichiers sont pour launchd. Ailleurs, lance scripts/auto-import.sh et scripts/watchdog.sh avec cron." "macOS only: these files are for launchd. Elsewhere, run scripts/auto-import.sh and scripts/watchdog.sh from cron.")"
case "$AUTO_VALIDATE" in
  0 | 1) ;;
  *) err "$(t "MEMORIA_AUTO_VALIDATE vaut 0 ou 1 (reçu : $AUTO_VALIDATE)." "MEMORIA_AUTO_VALIDATE must be 0 or 1 (got: $AUTO_VALIDATE).")" ;;
esac
if [ ! -f "$ROOT/packages/cli/dist/bin.js" ]; then
  warn "$(t "Memoria n’est pas encore construit dans $ROOT : l’import automatique échouera tant que « npm run build » n’y a pas été lancé." "Memoria is not built yet in $ROOT: the automatic import will fail until “npm run build” has run there.")"
fi

# Valeur à mettre dans le XML (& et < y sont spéciaux), puis dans le
# remplacement de sed (\, & et le séparateur | y sont spéciaux).
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
sed_escape() { printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'; }
REPO_SED="$(sed_escape "$(xml_escape "$ROOT")")"
HOME_SED="$(sed_escape "$(xml_escape "$HOME")")"

UID_NUM="$(id -u)"

# Chargé ou non : seul `launchctl print` le dit. Ni le code de sortie de
# bootstrap ni son absence d'erreur ne le prouvent (vu en vrai : un service
# annoncé chargé qui ne l'était pas, docs/v3/PASSATION-2026-08-04.md, #18).
is_loaded() { "$LAUNCHCTL" print "gui/$UID_NUM/$1" >/dev/null 2>&1; }

# Attend que l'étiquette $1 soit chargée ($2 = 1) ou déchargée ($2 = 0), par
# pas de 0,1 s et 3 s au plus, comme reloadService (packages/core, autostart).
wait_loaded() {
  i=0
  while :; do
    if is_loaded "$1"; then now=1; else now=0; fi
    [ "$now" = "$2" ] && return 0
    [ "$i" -ge 30 ] && return 1
    sleep 0.1
    i=$((i + 1))
  done
}

# Décharge (si besoin) puis charge $2 sous l'étiquette $1, et le VÉRIFIE.
# launchd ne libère pas le nom d'un service tout de suite après bootout : un
# bootstrap immédiat échoue, et sous `set -e` le script sortait alors en
# laissant l'import automatique déchargé, la surveillance jamais traitée. On
# attend donc la libération, on tente deux fois, et l'appelant décide de la
# suite. Le dernier message de launchctl reste dans LAST_LAUNCHCTL_ERROR.
LAST_LAUNCHCTL_ERROR=""
load_agent() {
  if is_loaded "$1"; then
    "$LAUNCHCTL" bootout "gui/$UID_NUM/$1" >/dev/null 2>&1 || true
    # Nom toujours pris après l'attente : bootstrap serait refusé, et `print`
    # verrait encore l'ANCIENNE tâche en train de partir, ce qui ferait
    # annoncer « Chargé » pour un service bientôt absent. On s'arrête là ; une
    # relance trouvera le fichier identique et la tâche déchargée, et la chargera.
    if ! wait_loaded "$1" 0; then
      LAST_LAUNCHCTL_ERROR="$(t "toujours chargé 3 s après bootout" "still loaded 3 s after bootout")"
      return 1
    fi
  fi
  attempt=1
  while [ "$attempt" -le 2 ]; do
    if LAST_LAUNCHCTL_ERROR="$("$LAUNCHCTL" bootstrap "gui/$UID_NUM" "$2" 2>&1 >/dev/null)"; then
      LAST_LAUNCHCTL_ERROR=""
    fi
    wait_loaded "$1" 1 && return 0
    attempt=$((attempt + 1))
  done
  return 1
}

# Variables MEMORIA_* du fichier installé $1 absentes du nouveau $2, au format
# NOM=valeur (valeur lue par plutil quand il est là) : --force réécrit tout le
# fichier, et une variable ajoutée à la main ne doit pas disparaître sans un mot.
lost_variables() {
  for key in $(grep -o '<key>MEMORIA_[A-Z0-9_]*</key>' "$1" 2>/dev/null | sed -e 's/<key>//' -e 's/<\/key>//' | sort -u || true); do
    grep -q "<key>$key</key>" "$2" && continue
    value="$(plutil -extract "EnvironmentVariables.$key" raw -o - "$1" 2>/dev/null || true)"
    if [ -n "$value" ]; then printf '%s=%s ' "$key" "$value"; else printf '%s ' "$key"; fi
  done
}

mkdir -p "$AGENTS_DIR" "$HOME/.memoria"
FAILED=""
for name in autoimport watchdog; do
  label="fr.primo-studio.memoria.$name"
  template="$ROOT/scripts/$label.plist"
  dest="$AGENTS_DIR/$label.plist"
  [ -f "$template" ] || err "$(t "Modèle introuvable : $template" "Template not found: $template")"
  tmp="$(mktemp)"
  # Le commentaire d'en-tête du modèle (« MODÈLE, pas un fichier à copier… »)
  # est retiré : il cite les repères, que les remplacements suivants
  # changeraient en vrais chemins, et le fichier installé se dirait modèle.
  # Les commentaires d'une ligne, utiles pour régler le fichier, restent.
  sed -e '/^<!--$/,/^-->$/d' \
    -e "s|__MEMORIA_REPO_DIR__|$REPO_SED|g" -e "s|__HOME__|$HOME_SED|g" \
    -e "s|__MEMORIA_AUTO_VALIDATE__|$AUTO_VALIDATE|g" "$template" >"$tmp"
  # Un repère oublié donnerait un chemin faux que launchd lancerait en silence.
  if grep -q '__[A-Z_]*__' "$tmp"; then
    rm -f "$tmp"
    err "$(t "Modèle mal rempli : $template" "Template not fully filled: $template")"
  fi
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
    # Rien à réécrire. Une tâche déjà chargée n'est pas rechargée pour rien :
    # chaque bootout coupe un import en cours, qui peut durer des heures.
    rm -f "$tmp"
    if [ "$LOAD" != 1 ]; then
      say "$(t "Déjà à jour : $dest" "Already up to date: $dest")"
      continue
    fi
    if is_loaded "$label"; then
      say "$(t "Déjà à jour et chargé : $label" "Already up to date and loaded: $label")"
      continue
    fi
  elif [ -f "$dest" ] && [ "$FORCE" != 1 ]; then
    rm -f "$tmp"
    warn "$(t "$dest existe déjà et diffère : gardé tel quel (--force pour le remplacer)." "$dest already exists and differs: kept as is (--force to replace it).")"
    continue
  else
    if [ -f "$dest" ]; then
      LOST="$(lost_variables "$dest" "$tmp")"
      if [ -n "$LOST" ]; then
        warn "$(t "--force retire du fichier des réglages faits à la main : ${LOST}; remets-les si tu en as besoin (docs/v3/VALIDATION-AUTOMATIQUE.md)." "--force removes settings added by hand from the file: ${LOST}; put them back if you need them (docs/v3/VALIDATION-AUTOMATIQUE.md).")"
      fi
    fi
    mv "$tmp" "$dest"
    chmod 644 "$dest"
    say "$(t "Écrit : $dest" "Written: $dest")"
  fi
  [ "$LOAD" = 1 ] || continue
  if load_agent "$label" "$dest"; then
    say "$(t "Chargé dans launchd : $label" "Loaded into launchd: $label")"
  else
    # On passe à la tâche suivante au lieu de sortir : la surveillance doit
    # être chargée même si l'import automatique ne l'est pas.
    printf '\033[1;31m✗ %s\033[0m\n' "$(t "Impossible de charger $label dans launchd${LAST_LAUNCHCTL_ERROR:+ ($LAST_LAUNCHCTL_ERROR)}. Relance ce script dans une minute, ou charge-le à la main :" "Could not load $label into launchd${LAST_LAUNCHCTL_ERROR:+ ($LAST_LAUNCHCTL_ERROR)}. Run this script again in a minute, or load it by hand:")" >&2
    printf '    launchctl bootstrap gui/$(id -u) %s\n' "$dest" >&2
    FAILED="$FAILED $label"
  fi
done
[ -z "$FAILED" ] || err "$(t "Pas chargé dans launchd :$FAILED" "Not loaded into launchd:$FAILED")"
