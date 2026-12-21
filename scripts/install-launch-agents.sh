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
#           --force    remplace des fichiers déjà installés qui diffèrent
#
# Pourquoi des modèles : launchd ne développe ni $HOME ni ~, les chemins d'un
# fichier de lancement doivent être absolus. Les fichiers versionnés ne
# contiennent donc que des repères (__MEMORIA_REPO_DIR__, __HOME__…), remplis
# ici avec les chemins de CETTE machine.
#
# Un fichier déjà installé qui diffère du modèle rempli est GARDÉ tel quel sans
# --force : on ne réécrit pas en silence un réglage fait à la main (une
# variable d'environnement ajoutée, un autre rythme).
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

mkdir -p "$AGENTS_DIR" "$HOME/.memoria"
for name in autoimport watchdog; do
  label="fr.primo-studio.memoria.$name"
  template="$ROOT/scripts/$label.plist"
  dest="$AGENTS_DIR/$label.plist"
  [ -f "$template" ] || err "$(t "Modèle introuvable : $template" "Template not found: $template")"
  tmp="$(mktemp)"
  sed -e "s|__MEMORIA_REPO_DIR__|$REPO_SED|g" -e "s|__HOME__|$HOME_SED|g" \
    -e "s|__MEMORIA_AUTO_VALIDATE__|$AUTO_VALIDATE|g" "$template" >"$tmp"
  # Un repère oublié donnerait un chemin faux que launchd lancerait en silence.
  if grep -q '__[A-Z_]*__' "$tmp"; then
    rm -f "$tmp"
    err "$(t "Modèle mal rempli : $template" "Template not fully filled: $template")"
  fi
  if [ -f "$dest" ] && ! cmp -s "$tmp" "$dest" && [ "$FORCE" != 1 ]; then
    rm -f "$tmp"
    warn "$(t "$dest existe déjà et diffère : gardé tel quel (--force pour le remplacer)." "$dest already exists and differs: kept as is (--force to replace it).")"
    continue
  fi
  mv "$tmp" "$dest"
  chmod 644 "$dest"
  say "$(t "Écrit : $dest" "Written: $dest")"
  if [ "$LOAD" = 1 ]; then
    # bootout d'abord : bootstrap refuse un service déjà chargé, et c'est ainsi
    # qu'une nouvelle version du fichier est prise en compte.
    "$LAUNCHCTL" bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
    "$LAUNCHCTL" bootstrap "gui/$(id -u)" "$dest"
    say "$(t "Chargé dans launchd : $label" "Loaded into launchd: $label")"
  fi
done
