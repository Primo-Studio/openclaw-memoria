#!/bin/sh
# Installe Memoria sur un Mac neuf — pensé pour quelqu'un qui ne code pas.
# Installs Memoria on a new Mac — written for people who don't code.
# Messages en français si la langue du système est le français, sinon en anglais.
# Une seule commande :
#   curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/stable/scripts/install-memoria.sh | sh
# ou, dépôt déjà cloné :  sh scripts/install-memoria.sh
#
# Fait : vérifie git + Node, clone/maj le dépôt, installe, construit, démarre le
# daemon, configure le PATH, active le lancement au login (macOS) et OUVRE
# l'interface web. Idempotent (relançable sans risque sur une machine propre).
#
# Canal suivi : la branche `stable`, avancée seulement à chaque version publiée.
# Une installation neuve la clone ; `memoria update` (git pull --ff-only) suit
# ensuite la branche du clone, donc les versions publiées et rien d'autre. Un tag
# seul ne marcherait pas : un clone de tag ne voit jamais la version suivante et
# `memoria update` répondrait « Déjà à jour » pour toujours.
#
# Variables d'environnement (défauts sensés — utiles surtout pour les tests) :
#   MEMORIA_BRANCH    canal à suivre : stable (défaut d'une installation neuve)
#                     ou memoria-v1 (développement, chaque correctif dès qu'il
#                     est poussé). Une installation EXISTANTE garde la branche
#                     de son clone tant que cette variable n'est pas donnée.
#   MEMORIA_REPO_URL  dépôt à cloner          (défaut : le dépôt GitHub public)
#   MEMORIA_REPO_DIR  dossier du dépôt        (défaut $HOME/openclaw-memoria)
#   MEMORIA_HOME      dossier de données      (défaut $HOME/.memoria/data), à
#                     choisir à la PREMIÈRE installation :
#                       curl -fsSL <adresse> | MEMORIA_HOME="/Volumes/MonDisque/memoria" sh
#                     Pour en changer ensuite : memoria move --to <dossier>
#   MEMORIA_BIN_DIR   dossier du raccourci    (défaut $HOME/.local/bin)
#   MEMORIA_ZSHRC     fichier de profil shell (défaut $HOME/.zshrc)
set -eu

REPO_URL="${MEMORIA_REPO_URL:-https://github.com/Primo-Studio/openclaw-memoria.git}"
DEFAULT_BRANCH=stable
# Branche demandée explicitement (vide = défaut). Gardée à part : une
# installation existante ne doit changer de canal que si on le demande.
BRANCH_ASKED="${MEMORIA_BRANCH:-}"
BRANCH="${BRANCH_ASKED:-$DEFAULT_BRANCH}"
# MEMORIA_HOME_REPO = ancien nom, accepté pour compatibilité.
DEST="${MEMORIA_REPO_DIR:-${MEMORIA_HOME_REPO:-$HOME/openclaw-memoria}}"
BIN_DIR="${MEMORIA_BIN_DIR:-$HOME/.local/bin}"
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
# Dossier demandé pour CETTE installation. Une installation existante garde le sien
# (config.toml l'emporte) : on le dit plus bas, on ne déplace rien en silence.
HOME_ASKED="${MEMORIA_HOME:-}"
case "$HOME_ASKED" in "~/"*) HOME_ASKED="$HOME/${HOME_ASKED#??}" ;; esac
ZSHRC="${MEMORIA_ZSHRC:-$HOME/.zshrc}"
OS="$(uname -s)"

# Langue des messages : français si LANG / LC_ALL / LC_MESSAGES commence par « fr », anglais sinon.
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  fr*) LANG_FR=1 ;;
  *) LANG_FR=0 ;;
esac
# t "texte français" "English text"
t() { if [ "$LANG_FR" = 1 ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

say()  { printf '\033[1;36m▸ %s\033[0m\n' "$1"; }
warn() { printf '\033[1;33m⚠ %s\033[0m\n' "$1"; }
err()  { printf '\033[1;31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

# 0) Outils de développement (git). Sur macOS ils arrivent avec les
#    Command Line Tools d'Apple — on déclenche le popup système si absents.
if [ "$OS" = "Darwin" ]; then
  if ! xcode-select -p >/dev/null 2>&1; then
    say "$(t "Memoria a besoin des outils de développement Apple (gratuits, ~5 min)." "Memoria needs Apple's developer tools (free, about 5 min).")"
    say "$(t "Une fenêtre système va s’ouvrir : clique sur « Installer » et attends la fin." "A system window will open: click “Install” and wait until it finishes.")"
    xcode-select --install || true # déjà en cours d'installation = pas une erreur
    # La commande d'origine est un `curl | sh` collé : après ~5 min d'attente, le
    # Terminal a souvent été fermé et elle n'est plus sous les yeux. On la
    # RÉÉCRIT EN ENTIER plutôt que de dire « relance la même commande ».
    printf '\n\033[1;36m▸ %s\033[0m\n' "$(t "Quand l’installation est terminée, laisse cette fenêtre ouverte et recopie la ligne ci-dessous :" "When the installation is done, keep this window open and paste the line below again:")"
    # Un canal choisi à la main est réécrit lui aussi : sans lui, la commande
    # recopiée installerait le canal par défaut.
    # Idem pour le dossier des données (entre apostrophes : il peut contenir une espace).
    AGAIN=""
    [ -z "$BRANCH_ASKED" ] || AGAIN="MEMORIA_BRANCH=$BRANCH "
    [ -z "$HOME_ASKED" ] || AGAIN="${AGAIN}MEMORIA_HOME='$(printf '%s' "$HOME_ASKED" | sed "s/'/'\\\\''/g")' "
    printf '\n  curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/%s/scripts/install-memoria.sh | %ssh\n\n' "$BRANCH" "$AGAIN"
    exit 0
  fi
else
  command -v git >/dev/null 2>&1 || err "$(t "git manquant. Installe-le (ex. sudo apt install git) puis relance ce script." "git is missing. Install it (e.g. sudo apt install git), then run this script again.")"
fi
say "$(t "Outils de développement OK" "Developer tools OK")"

# 1) Node >= 20 (22 LTS recommandé pour cohabiter avec OpenClaw)
# Message pour quelqu'un qui n'a jamais installé Node : sur nodejs.org il faut
# choisir entre plusieurs boutons, puis entre arm64 et x64. On dit lequel.
command -v node >/dev/null 2>&1 || err "$(t "Node.js manquant. Va sur https://nodejs.org, prends le bouton « LTS », télécharge le fichier .pkg pour macOS (Apple Silicon si ton Mac est un M1/M2/M3/M4), double-clique dessus, suis les étapes, puis reviens ici et relance cette commande." "Node.js is missing. Go to https://nodejs.org, pick the “LTS” button, download the .pkg file for macOS (Apple Silicon if your Mac is an M1/M2/M3/M4), double-click it and follow the steps, then come back here and run this command again.")"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || err "$(t "Node $NODE_MAJOR détecté ; Memoria requiert Node 20+ (22 LTS conseillé)." "Node $NODE_MAJOR found; Memoria requires Node 20+ (22 LTS recommended).")"
if [ $((NODE_MAJOR % 2)) -ne 0 ]; then
  warn "$(t "Node $(node -v) est une version non-LTS (numéro impair). Recommandé : Node 22 LTS depuis https://nodejs.org. On continue quand même." "Node $(node -v) is a non-LTS release (odd number). Recommended: Node 22 LTS from https://nodejs.org. Continuing anyway.")"
fi
say "Node $(node -v) OK"

# Vérifie que la branche existe sur le dépôt distant AVANT de cloner ou de
# tirer : sinon git répond « Remote branch stable not found in upstream origin »,
# en anglais et sans dire quoi faire. C'est le cas tant qu'aucune version n'a été
# publiée sur le canal stable. `ls-remote --exit-code` rend 2 quand le dépôt
# répond mais que la branche manque ; tout autre échec vient du réseau ou du
# dépôt lui-même. $1 = dépôt (URL, ou « origin » avec $2 = dossier du clone).
check_branch() {
  rc=0
  if [ -n "${2:-}" ]; then
    git -C "$2" ls-remote --exit-code --heads "$1" "refs/heads/$BRANCH" >/dev/null 2>&1 || rc=$?
  else
    git ls-remote --exit-code --heads "$1" "refs/heads/$BRANCH" >/dev/null 2>&1 || rc=$?
  fi
  [ "$rc" = 0 ] && return 0
  if [ "$rc" = 2 ] && [ "$BRANCH" = "$DEFAULT_BRANCH" ]; then
    err "$(t "La branche « $BRANCH » n’existe pas encore sur le dépôt : aucune version n’a encore été publiée sur ce canal. Pour installer la version en cours de développement, colle plutôt :
  curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/memoria-v1/scripts/install-memoria.sh | MEMORIA_BRANCH=memoria-v1 sh" "The “${BRANCH}” branch does not exist on the repository yet: no version has been released on this channel. To install the development version instead, paste:
  curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/memoria-v1/scripts/install-memoria.sh | MEMORIA_BRANCH=memoria-v1 sh")"
  elif [ "$rc" = 2 ]; then
    err "$(t "La branche « $BRANCH » (MEMORIA_BRANCH) n’existe pas sur le dépôt. Canaux possibles : stable (versions publiées) ou memoria-v1 (développement)." "The “${BRANCH}” branch (MEMORIA_BRANCH) does not exist on the repository. Possible channels: stable (released versions) or memoria-v1 (development).")"
  else
    err "$(t "Impossible de joindre le dépôt Memoria ($1). Vérifie la connexion Internet, puis relance la même commande." "Could not reach the Memoria repository ($1). Check the Internet connection, then run the same command again.")"
  fi
}

# 2) cloner ou mettre à jour — avec GARDE ANTI-ÉCRASEMENT : si le dépôt local
#    contient des modifications, on REFUSE de faire un reset --hard dessus
#    (protège une machine de développement d'une relance accidentelle).
if [ -d "$DEST/.git" ]; then
  if [ -n "$(git -C "$DEST" status --porcelain)" ]; then
    err "$(t "Des modifications locales existent dans $DEST : ce script est réservé aux installations propres. Utilise plutôt : memoria update" "$DEST has local changes: this script is only for clean installs. Use this instead: memoria update")"
  fi
  # Installation existante : elle garde SA branche (celle que `memoria update`
  # suit déjà), sauf demande explicite. Sans cela, une relance de l'installateur
  # basculait un clone de développement (memoria-v1) sur le canal stable, par
  # un reset --hard. Tête détachée (aucune branche) : canal par défaut.
  if [ -z "$BRANCH_ASKED" ]; then
    BRANCH="$(git -C "$DEST" symbolic-ref --short -q HEAD || true)"
    [ -n "$BRANCH" ] || BRANCH="$DEFAULT_BRANCH"
  fi
  check_branch origin "$DEST"
  # Des commits locaux pas encore publiés seraient effacés par le reset --hard
  # plus bas, et la garde ci-dessus ne voit que les fichiers modifiés, pas les
  # commits. Le contrôle se fait AVANT le fetch, contre l'origine déjà connue :
  # sur un clone partiel (le cas de toute installation faite par ce script),
  # la branche locale et origin/<branche> partagent alors la même limite
  # d'historique et le calcul est juste. Après un fetch --depth 1, le nouveau
  # commit d'origine n'aurait plus de parents connus et toute la branche
  # locale passerait pour du travail non publié.
  OLD_ORIGIN="$(git -C "$DEST" rev-parse -q --verify "refs/remotes/origin/$BRANCH" || true)"
  if [ -n "$OLD_ORIGIN" ] && git -C "$DEST" show-ref --verify -q "refs/heads/$BRANCH" &&
    [ "$(git -C "$DEST" rev-list --count "$OLD_ORIGIN..refs/heads/$BRANCH")" != 0 ]; then
    err "$(t "La branche $BRANCH de $DEST contient des commits qui ne sont pas sur le dépôt : ce script les effacerait. Utilise plutôt : memoria update" "The $BRANCH branch in $DEST has commits that are not on the repository: this script would erase them. Use this instead: memoria update")"
  fi
  say "$(t "Mise à jour du dépôt dans $DEST (branche $BRANCH)" "Updating the repository in $DEST (branch $BRANCH)")"
  # Un clone partiel ne suit qu'UNE branche (celle du clone) : pour changer de
  # canal, on ajoute la nouvelle à ce que suit origin. Sans cela origin/<branche>
  # n'était jamais créée, `checkout` ne la trouvait pas et `memoria update` ne
  # pouvait pas la suivre ensuite.
  FETCH_SPECS="$(git -C "$DEST" config --get-all remote.origin.fetch || true)"
  if ! printf '%s\n' "$FETCH_SPECS" | grep -qxF -e '+refs/heads/*:refs/remotes/origin/*' -e "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"; then
    git -C "$DEST" remote set-branches --add origin "$BRANCH"
  fi
  # --depth 1 seulement sur un clone déjà partiel : sur un clone complet, il le
  # rendrait partiel et couperait son historique.
  if [ "$(git -C "$DEST" rev-parse --is-shallow-repository)" = true ]; then
    git -C "$DEST" fetch --depth 1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
  else
    git -C "$DEST" fetch origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
  fi
  git -C "$DEST" checkout -q "$BRANCH"
  git -C "$DEST" reset -q --hard "origin/$BRANCH"
else
  check_branch "$REPO_URL"
  say "$(t "Clonage de Memoria dans $DEST (branche $BRANCH)" "Cloning Memoria into $DEST (branch $BRANCH)")"
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$DEST"
fi

# 3) installer + construire
# Mesuré le 28/08 sur une installation neuve (cache npm vide) : 21 s, 338 paquets,
# AUCUNE compilation native — better-sqlite3 et sqlite-vec passent par des binaires
# précompilés (prebuild-install). Le piège classique « Xcode / node-gyp » ne se
# produit pas. Sur une connexion lente, compter plutôt 1 à 3 min.
# `ci` et non `install` : les dépendances installées sont EXACTEMENT celles du
# package-lock.json versionné, celles sur lesquelles la suite de tests est verte.
# `install` pouvait réécrire le lock et résoudre d'autres versions (et salir le
# clone, ce qui bloquait ensuite `memoria update`).
say "$(t "Installation des dépendances (1 à 2 min)…" "Installing dependencies (1 to 2 min)…")"
npm --prefix "$DEST" ci --no-audit --no-fund
say "$(t "Construction…" "Building…")"
npm --prefix "$DEST" run build
# Marqueur de build : la révision réellement construite, posée APRÈS le build
# seulement (set -e : un build raté sort avant, et rien ne prétend qu'il a eu
# lieu). Sans lui, après une installation neuve, GET /v1/health renvoyait
# `built_sha: null` : impossible de savoir quelle révision tournait, et le
# premier `memoria update` reconstruisait pour rien. Format COURT, comme
# `memoria update` le compare (packages/daemon/src/update.ts, gitSha) : un SHA
# long ne serait jamais égal et relancerait un build à chaque mise à jour.
git -C "$DEST" rev-parse --short HEAD >"$DEST/.memoria-built-sha"

# 4) raccourci CLI 'memoria' dans ~/.local/bin — node est résolu AU RUNTIME
#    (command -v node), avec repli sur le chemin figé au moment de l'install
#    (si le PATH du shell de login diffère, ex. lancement par double-clic).
mkdir -p "$BIN_DIR"
NODE_AT_INSTALL="$(command -v node)"
cat > "$BIN_DIR/memoria" <<EOF
#!/bin/sh
# Raccourci Memoria (généré par install-memoria.sh).
MEMORIA_NODE_FALLBACK="$NODE_AT_INSTALL"
NODE_BIN="\$(command -v node 2>/dev/null || true)"
[ -n "\$NODE_BIN" ] || NODE_BIN="\$MEMORIA_NODE_FALLBACK"
exec "\$NODE_BIN" "$DEST/packages/cli/dist/bin.js" "\$@"
EOF
chmod +x "$BIN_DIR/memoria"

# 5) init + démarrage du daemon. `memoria init` est idempotent (config déjà en
#    place = « ✓ config existante », code 0) : toute VRAIE erreur s'affiche et
#    arrête le script — on n'avale plus sa sortie.
#    Sur macOS c'est `autostart on` qui DÉMARRE le daemon (sous launchd, et il
#    attend qu'il réponde) : enchaîner « start » puis « autostart on » lançait
#    DEUX daemons — le direct gardait daemon.lock et le service launchd
#    bouclait en exit 1 toutes les ~10 s, sur chaque installation neuve.
say "$(t "Initialisation du stockage…" "Setting up storage…")"
"$BIN_DIR/memoria" init
# Lu APRÈS init, qui vient d'écrire le dossier retenu dans config.toml.
DATA="$(memoria_data_dir)"
say "$(t "Tes données sont dans : $DATA (pour les déplacer : memoria move --to <dossier>)" "Your data is in: $DATA (to move it: memoria move --to <folder>)")"
if [ -n "$HOME_ASKED" ] && [ "$(cd "$HOME_ASKED" 2>/dev/null && pwd -P)" != "$(cd "$DATA" 2>/dev/null && pwd -P)" ]; then
  warn "$(t "Memoria était déjà installé avec ce dossier : MEMORIA_HOME ($HOME_ASKED) n’est pas pris en compte. Pour y déplacer tes données : memoria move --to \"$HOME_ASKED\"" "Memoria was already installed with this folder: MEMORIA_HOME ($HOME_ASKED) is not used. To move your data there: memoria move --to \"$HOME_ASKED\"")"
fi
if [ "$OS" = "Darwin" ]; then
  # ⚠️ NON VÉRIFIÉ en conditions neuves (au 28/08). Le label launchd
  #    `fr.primo-studio.memoria` est une constante et `launchctl bootout` est scopé
  #    à l'UID, pas à $HOME : impossible de tester ce chemin sur une machine de
  #    développement sans couper le service de production. À valider une fois sur
  #    une VM ou un second compte macOS. Voir docs/v3/TODO.md T8.
  say "$(t "Démarrage du service (lancement automatique à l’ouverture de session)…" "Starting the service (starts automatically when you log in)…")"
  "$BIN_DIR/memoria" autostart on
else
  say "$(t "Démarrage du service…" "Starting the service…")"
  "$BIN_DIR/memoria" start
  warn "$(t "Lancement auto au login : macOS uniquement pour l’instant. Après un redémarrage, lance « memoria start »." "Start at login: macOS only for now. After a restart, run “memoria start”.")"
fi

# 6) PATH dans le profil shell — bloc marqué, ajouté UNE seule fois.
if [ ! -f "$ZSHRC" ] || ! grep -q '# >>> memoria >>>' "$ZSHRC"; then
  {
    printf '\n# >>> memoria >>>\n'
    printf 'export PATH="%s:$PATH"\n' "$BIN_DIR"
    printf '# <<< memoria <<<\n'
  } >>"$ZSHRC"
  say "$(t "Commande « memoria » ajoutée au PATH ($ZSHRC)" "“memoria” command added to your PATH ($ZSHRC)")"
else
  say "$(t "PATH déjà configuré ($ZSHRC)" "PATH already set ($ZSHRC)")"
fi
case ":$PATH:" in
  *":$BIN_DIR:"*) : ;;
  *) PATH="$BIN_DIR:$PATH" ;; # pour la suite de CE script
esac

# 7) URL de l'interface (token d'accès dans daemon.json) + ouverture auto
if [ -f "$DATA/daemon.json" ]; then
  PORT="$(node -p 'require(process.argv[1]).port' "$DATA/daemon.json")"
  TOKEN="$(node -p 'require(process.argv[1]).admin_token' "$DATA/daemon.json")"
  URL="http://127.0.0.1:$PORT/ui/#token=$TOKEN"
  printf '\n\033[1;32m✓ %s\033[0m\n' "$(t "Memoria est installé et lancé." "Memoria is installed and running.")"
  printf '   %s %s\n' "$(t "Interface :" "Interface:")" "$URL"
  printf '   %s\n' "$(t "Pour rouvrir l’interface plus tard : tape « memoria ui »." "To open the interface again later, type “memoria ui”.")"
  if [ "$OS" = "Darwin" ]; then
    printf '   %s\n' "$(t "Memoria démarre tout seul au prochain allumage du Mac." "Memoria starts on its own the next time the Mac starts.")"
  fi
  printf '\n   %s\n\n' "$(t "Pour relier cette machine à un autre Mac de ton équipe (le hub) : Réglages → « Relier au hub »." "To link this machine to another Mac of your team (the hub): Settings → “Link to the hub”.")"
  case "$OS" in
    Darwin)
      open "$URL" || warn "$(t "Impossible d’ouvrir le navigateur automatiquement : copie l’adresse ci-dessus dans Safari." "Couldn’t open the browser automatically: paste the address above into Safari.")"
      ;;
    *)
      if command -v xdg-open >/dev/null 2>&1; then
        xdg-open "$URL" >/dev/null 2>&1 || warn "$(t "Impossible d’ouvrir le navigateur automatiquement : copie l’adresse ci-dessus." "Couldn’t open the browser automatically: copy the address above.")"
      fi
      ;;
  esac
else
  printf '\n\033[1;32m✓ %s\033[0m %s\n\n' "$(t "Installé." "Installed.")" "$(t "Lance « memoria start » puis « memoria ui » pour ouvrir l’interface." "Run “memoria start”, then “memoria ui” to open the interface.")"
fi
