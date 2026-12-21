#!/bin/sh
# Installe Memoria sur un Mac neuf — pensé pour quelqu'un qui ne code pas.
# Installs Memoria on a new Mac — written for people who don't code.
# Messages en français si la langue du système est le français, sinon en anglais.
# Une seule commande :
#   curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/memoria-v1/scripts/install-memoria.sh | sh
# ou, dépôt déjà cloné :  sh scripts/install-memoria.sh
#
# Fait : vérifie git + Node, clone/maj le dépôt, installe, construit, démarre le
# daemon, configure le PATH, active le lancement au login (macOS) et OUVRE
# l'interface web. Idempotent (relançable sans risque sur une machine propre).
#
# Variables d'environnement (défauts sensés — utiles surtout pour les tests) :
#   MEMORIA_REPO_DIR  dossier du dépôt        (défaut $HOME/openclaw-memoria)
#   MEMORIA_HOME      dossier de données      (défaut $HOME/.memoria/data)
#   MEMORIA_BIN_DIR   dossier du raccourci    (défaut $HOME/.local/bin)
#   MEMORIA_ZSHRC     fichier de profil shell (défaut $HOME/.zshrc)
set -eu

REPO_URL="${MEMORIA_REPO_URL:-https://github.com/Primo-Studio/openclaw-memoria.git}"
BRANCH="${MEMORIA_BRANCH:-memoria-v1}"
# MEMORIA_HOME_REPO = ancien nom, accepté pour compatibilité.
DEST="${MEMORIA_REPO_DIR:-${MEMORIA_HOME_REPO:-$HOME/openclaw-memoria}}"
BIN_DIR="${MEMORIA_BIN_DIR:-$HOME/.local/bin}"
DATA="${MEMORIA_HOME:-$HOME/.memoria/data}"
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
    printf '\n  curl -fsSL https://raw.githubusercontent.com/Primo-Studio/openclaw-memoria/%s/scripts/install-memoria.sh | sh\n\n' "$BRANCH"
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

# 2) cloner ou mettre à jour — avec GARDE ANTI-ÉCRASEMENT : si le dépôt local
#    contient des modifications, on REFUSE de faire un reset --hard dessus
#    (protège une machine de développement d'une relance accidentelle).
if [ -d "$DEST/.git" ]; then
  if [ -n "$(git -C "$DEST" status --porcelain)" ]; then
    err "$(t "Des modifications locales existent dans $DEST : ce script est réservé aux installations propres. Utilise plutôt : memoria update" "$DEST has local changes: this script is only for clean installs. Use this instead: memoria update")"
  fi
  say "$(t "Mise à jour du dépôt dans $DEST" "Updating the repository in $DEST")"
  git -C "$DEST" fetch --depth 1 origin "$BRANCH"
  git -C "$DEST" checkout "$BRANCH"
  git -C "$DEST" reset --hard "origin/$BRANCH"
else
  say "$(t "Clonage de Memoria dans $DEST" "Cloning Memoria into $DEST")"
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$DEST"
fi

# 3) installer + construire
# Mesuré le 28/08 sur une installation neuve (cache npm vide) : 21 s, 338 paquets,
# AUCUNE compilation native — better-sqlite3 et sqlite-vec passent par des binaires
# précompilés (prebuild-install). Le piège classique « Xcode / node-gyp » ne se
# produit pas. Sur une connexion lente, compter plutôt 1 à 3 min.
# ⚠️ `install` et non `ci` alors qu'un package-lock.json est versionné : le lock
#    peut être réécrit et résoudre d'autres versions que celles sur lesquelles la
#    suite de tests est verte. À basculer sur `npm ci` — voir docs/v3/TODO.md T18.
say "$(t "Installation des dépendances (1 à 2 min)…" "Installing dependencies (1 to 2 min)…")"
npm --prefix "$DEST" install --no-audit --no-fund
# ⚠️ Ce build ne pose PAS le marqueur `.memoria-built-sha` (seul `memoria update`
#    l'écrit) : après une installation neuve, `GET /v1/health` renvoie donc
#    `built_sha: null` et on ne peut pas savoir à distance quelle version tourne.
#    Voir docs/v3/TODO.md T18 et docs/v3/INSTALLER-ET-METTRE-A-JOUR.md § 9.
say "$(t "Construction…" "Building…")"
npm --prefix "$DEST" run build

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
  PORT="$(node -p "require('$DATA/daemon.json').port")"
  TOKEN="$(node -p "require('$DATA/daemon.json').admin_token")"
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
