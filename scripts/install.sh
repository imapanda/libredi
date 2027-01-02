#!/bin/sh
# Installs Libredi on a Linux server with Docker Compose, from a release: checks what it needs, gets
# the files of the release (libredi-<version>.tar.gz, checked against the release's SHA256SUMS, and
# that file against its signature), prepares .env with random passwords, configures HTTPS for a
# domain, pulls the images of the release from GitHub Container Registry, by the digests whose
# signature it checked, starts the stack, and creates the first admin token. See docs/install.md.
#
#   sh install.sh [--version vX.Y.Z] [--dir <folder>] [--domain <name>] [--email <address>]
#                 [--port <port>] [--sftp] [--source <checkout>] [--build] [--upgrade]
#                 [--backup-recipients <file>] [--backup-sign-key <file>] [--backup-plaintext]
#                 [--backup-identity <file>] [--accept-checks] [--accept-connectors]
#                 [--allow-downgrade] [--project <name>] [--skip-signatures] [--check] [--dry-run]
#
#   --version   the release to install (default: the latest release, pre-releases excluded)
#   --dir       where to install (default: ~/libredi)
#   --domain    HTTPS for this name, with a certificate from Let's Encrypt: publishes the ports 80
#               and 443 of this machine. Its DNS record must point here.
#   --email     the address Let's Encrypt writes to before a certificate expires
#   --port      the port of the plain proxy, on 127.0.0.1 only (default 8080)
#   --sftp      also start the SFTP gateway for partners (docs/sftp-gateway.md)
#   --source    take the files from this checkout instead of downloading a release
#   --build     build the images from the files instead of pulling them (with --source)
#   --images    with --source, run the published images of this tag instead (edge, sha-<commit>)
#   --upgrade   move an installation to another --version, after a backup (docs/upgrades.md),
#               encrypted to the age public keys of --backup-recipients <file> (default:
#               $LIBREDI_BACKUP_RECIPIENTS), signed with --backup-sign-key <file> (default:
#               $LIBREDI_BACKUP_SIGNING_KEY), or --backup-plaintext (docs/backup.md); the backup
#               is restored into a throw-away database to check it before the migrations when it
#               is plaintext, or with --backup-identity <file> (default $LIBREDI_BACKUP_IDENTITY),
#               the age private key; else only its checksums are checked. An older version than
#               the one installed is refused: --allow-downgrade, only after restoring a backup of
#               that older version (docs/upgrades.md)
#   --accept-checks  with --upgrade, go on although the checks before an upgrade list something: you
#               read it, and it is past or cannot be fixed (a test file received from no partner)
#   --accept-connectors  with --upgrade, go on although the new connectors say that they would not start
#               with your configuration as they should: no file is taken until it is fixed
#   --project   the name of its Compose project (default libredi), for a second installation on the
#               same machine: its containers, volumes and networks are its own
#   --skip-signatures
#               install without checking who signed the release and its images: for a network that
#               does not reach Sigstore, when you checked them yourself (docs/ci-cd.md)
#   --check     only check the prerequisites
#   --dry-run   say what it would do, and change nothing
#
# It can run again: what is done is kept (.env, its passwords, the data, the admin token), and the
# options given change only the settings they name. It never runs sudo and installs nothing
# system-wide: install Docker Engine 28 or later first, and run this as a user allowed to use it.
# No password or token is printed: they stay in .env and in first-admin-token, readable by their
# owner only.
set -eu

# The whole script is one command, from this brace to the last one: the shell has read all of it
# before it runs any of it. Run from the folder of the installation, an upgrade replaces this very
# file by the new release's, and the shell would go on in the middle of that one.
{

repository=imapanda/libredi
registry=ghcr.io/imapanda
# What checks the signatures: cosign, in its own image, by digest, so that nothing more is installed
# and the version is the one tested. The pin is that of .github/build-tools/Dockerfile.
cosign_image=ghcr.io/sigstore/cosign/cosign:v3.1.7@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d
# The images of compose.images.yaml, and for each the variable of .env that holds its digest.
release_images="api connectors mcp postgres proxy translator web worker"
dir="${HOME:-}/libredi"
version=""
domain=""
email=""
port=""
sftp=""
source_dir=""
images=""
build=""
upgrade=""
backup_recipients=${LIBREDI_BACKUP_RECIPIENTS:-}
backup_sign_key=${LIBREDI_BACKUP_SIGNING_KEY:-}
backup_plaintext=""
backup_identity=${LIBREDI_BACKUP_IDENTITY:-}
allow_downgrade=""
accept_checks=""
accept_connectors=""
project=""
skip_signatures=""
check_only=""
dry=""

usage() {
  cat >&2 <<'EOF'
usage: sh install.sh [--version vX.Y.Z] [--dir <folder>] [--domain <name>] [--email <address>]
                      [--port <port>] [--sftp] [--source <checkout>] [--build] [--upgrade]
                      [--backup-recipients <file>] [--backup-sign-key <file>]
                      [--backup-plaintext] [--backup-identity <file>] [--accept-checks]
                      [--accept-connectors] [--allow-downgrade] [--project <name>]
                      [--skip-signatures] [--check] [--dry-run]
See the head of this script, or docs/install.md.
EOF
  exit 2
}
fail() {
  echo "install: $*" >&2
  # After the backup of an upgrade, say where it is: the next run goes on, or it restores.
  if [ -n "${previous:-}" ] && [ -n "${backup_done:-}" ]; then
    echo "install: the backup of Libredi $previous is in $dir/$backup_done: run this again to go on, or roll back with it (docs/upgrades.md)" >&2
  fi
  exit 1
}
step() {
  echo "==> $*"
}
# A command that changes something: shown, not run, with --dry-run.
run() {
  if [ -n "$dry" ]; then
    echo "    would run: $*"
  else
    "$@"
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version | --dir | --domain | --email | --port | --project | --source | --images | --backup-recipients | --backup-sign-key | --backup-identity)
      [ $# -ge 2 ] || usage
      case "$1" in
        --backup-recipients) backup_recipients=$2 ;;
        --backup-sign-key) backup_sign_key=$2 ;;
        --backup-identity) backup_identity=$2 ;;
        --version) version=$2 ;;
        --dir) dir=$2 ;;
        --domain) domain=$2 ;;
        --email) email=$2 ;;
        --port) port=$2 ;;
        --project) project=$2 ;;
        --source) source_dir=$2 ;;
        --images) images=$2 ;;
      esac
      shift 2
      ;;
    --sftp) sftp=1; shift ;;
    --build) build=1; shift ;;
    --upgrade) upgrade=1; shift ;;
    --allow-downgrade) allow_downgrade=1; shift ;;
    --accept-checks) accept_checks=1; shift ;;
    --accept-connectors) accept_connectors=1; shift ;;
    --backup-plaintext) backup_plaintext=1; shift ;;
    --skip-signatures) skip_signatures=1; shift ;;
    --check) check_only=1; shift ;;
    --dry-run) dry=1; shift ;;
    -h | --help)
      # Read from a pipe (curl | sh -s -- --help), it has no file to quote.
      if ! [ -f "$0" ] || ! grep -q '^# *sh install\.sh ' "$0"; then usage; fi
      sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"
      exit 0
      ;;
    *) echo "install: unknown argument $1" >&2; usage ;;
  esac
done

# --- The options, checked before anything is done -------------------------------------------------

matches() { printf '%s\n' "$1" | grep -Eq "$2"; }
# Characters a value of .env or of a Caddyfile may hold here: no space, quote, brace or new line.
plain() { case "$1" in *[!A-Za-z0-9._@+-]* | "") return 1 ;; esac; }

valid_version() {
  plain "$1" && matches "$1" \
    '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
}
if [ -n "$version" ]; then
  version=v${version#v}
  valid_version "$version" ||
    fail "--version expects a release such as v1.0.0 or v1.0.0-rc.1, not '$version'"
fi
if [ -n "$port" ]; then
  case "$port" in '' | *[!0-9]*) fail "--port expects a number, not '$port'" ;; esac
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || fail "--port must be between 1 and 65535"
fi
if [ -n "$project" ]; then
  # What Compose takes as a project name.
  if ! { plain "$project" && [ ${#project} -le 63 ] && matches "$project" '^[a-z0-9][a-z0-9_-]*$'; }; then
    fail "--project expects lower-case letters, digits, '-' and '_', such as libredi-test, not '$project'"
  fi
fi
if [ -n "$domain" ]; then
  domain=$(printf '%s' "$domain" | tr '[:upper:]' '[:lower:]')
  if ! { plain "$domain" && [ ${#domain} -le 253 ] && matches "$domain" \
    '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'; }; then
    fail "--domain expects a host name such as edi.example.org, not '$domain'"
  fi
fi
if [ -n "$email" ]; then
  if ! { plain "$email" && matches "$email" '^[A-Za-z0-9._+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}$'; }; then
    fail "--email expects an address such as ops@example.org, not '$email'"
  fi
fi
[ -z "$build" ] || [ -n "$source_dir" ] || fail "--build needs --source: a release runs its published images"
if [ -n "$images" ]; then
  [ -n "$source_dir" ] && [ -z "$build" ] && [ -z "$version" ] ||
    fail "--images goes with --source, and without --build or --version"
  # A tag of the images (docs/ci-cd.md, "Publishing"): letters, digits, '.', '_' and '-'.
  case "$images" in
    *[!A-Za-z0-9._-]* | [.-]*) fail "--images expects a tag of the images such as edge, not '$images'" ;;
  esac
  [ ${#images} -le 128 ] || fail "--images expects a tag of the images such as edge, not '$images'"
fi
if [ -n "$source_dir" ]; then
  [ -f "$source_dir/compose.yaml" ] && [ -f "$source_dir/scripts/init-env.sh" ] ||
    fail "--source $source_dir is not a checkout of Libredi (no compose.yaml)"
  source_dir=$(cd "$source_dir" && pwd)
  [ -n "$build" ] || [ -n "$version" ] || [ -n "$images" ] ||
    fail "--source needs --build, --images <tag>, or a --version whose published images to run"
fi
# The files of the backup before an upgrade, by absolute path: the backup runs in --dir.
absolute() { case "$1" in /*) echo "$1" ;; *) echo "$(pwd)/$1" ;; esac; }
case "$dir" in
  "" | /) fail "--dir must name a folder" ;;
  /*) ;;
  *) dir=$(pwd)/$dir ;;
esac
# As Docker records it, and compares it: without `.`, `..`, a double slash, nor a slash at the end.
dir=$(
  set -f
  IFS=/
  plain=""
  for part in $dir; do
    case "$part" in
      "" | .) ;;
      ..) plain=${plain%/*} ;;
      *) plain="$plain/$part" ;;
    esac
  done
  printf '%s\n' "$plain"
)
[ -n "$dir" ] || fail "--dir must name a folder"

# --- 1. Prerequisites (nothing is changed) --------------------------------------------------------

step "Checking the prerequisites"
[ "$(uname -s)" = Linux ] || fail "this script installs on Linux; see docs/development.md for other systems"
case "$(uname -m)" in
  x86_64 | amd64 | aarch64 | arm64) ;;
  *) fail "unsupported processor $(uname -m): Libredi is built for amd64 and arm64" ;;
esac
for tool in curl tar docker od sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is missing: install it first"
done
docker_version=$(docker version --format '{{.Server.Version}}' 2>/dev/null) ||
  fail "cannot talk to Docker: is it running, and may this user use it (group docker)?"
docker_major=${docker_version%%.*}
case "$docker_major" in '' | *[!0-9]*) fail "cannot read the version of Docker: $docker_version" ;; esac
[ "$docker_major" -ge 28 ] ||
  fail "Docker $docker_version is too old: Libredi needs Docker Engine 28 or later"
compose_version=$(docker compose version --short 2>/dev/null) ||
  fail "Docker Compose v2 is missing (the plugin docker compose)"
compose_version=${compose_version#v}
compose_major=${compose_version%%.*}
compose_minor=${compose_version#*.}
compose_minor=${compose_minor%%.*}
case "$compose_major.$compose_minor" in
  *[!0-9.]* | .* | *.) fail "cannot read the version of Docker Compose: $compose_version" ;;
esac
# compose.images.yaml uses `!reset`, which Compose reads from 2.24 on.
[ "$compose_major" -gt 2 ] || { [ "$compose_major" -eq 2 ] && [ "$compose_minor" -ge 24 ]; } ||
  fail "Docker Compose $compose_version is too old: Libredi needs 2.24 or later"
echo "Linux $(uname -m), Docker $docker_version, Compose $compose_version"
if [ -n "$check_only" ]; then
  echo "Everything Libredi needs is here."
  exit 0
fi

# --- 2. The release -------------------------------------------------------------------------------

if [ -z "$version" ] && [ -z "$source_dir" ]; then
  latest=$(curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --max-time 30 \
    "https://api.github.com/repos/$repository/releases/latest" 2>/dev/null |
    sed -n 's/^ *"tag_name": *"\(v[0-9A-Za-z.-]*\)".*/\1/p' | head -n 1) || latest=""
  [ -n "$latest" ] || fail "no release found: choose one with --version (https://github.com/$repository/releases)"
  valid_version "$latest" || fail "the latest release has a name this script does not expect: '$latest'"
  version=$latest
fi
image_tag=${version#v}
[ -z "$images" ] || image_tag=$images
if [ -n "$source_dir" ]; then
  origin="source $source_dir"
  [ -z "$images" ] || origin="$origin with the images $images"
else
  origin="release $version"
fi

# What is in --dir: nothing yet, this installation again (a re-run, or the retry of a run that
# failed), or another one, which only --upgrade replaces.
marker="$dir/.libredi-install"
if [ -n "$source_dir" ]; then from=source; else from=release; fi
# What is installed, as the marker records it: the release, or the images run with a checkout
# (images:<tag>), or `source` for a checkout built here, which is copied again at every run.
if [ -n "$images" ]; then label="images:$images"; else label=${version:-source}; fi
installed=""
installed_from=""
installed_state=""
token_done=""
previous=""
backup_done=""
same=""
if [ -f "$marker" ]; then
  installed=$(sed -n 's/^version=//p' "$marker" | head -n 1)
  installed_from=$(sed -n 's/^from=//p' "$marker" | head -n 1)
  installed_state=$(sed -n 's/^state=//p' "$marker" | head -n 1)
  token_done=$(sed -n 's/^token=//p' "$marker" | head -n 1)
  # An upgrade under way: the version it replaces, and its backup once taken.
  previous=$(sed -n 's/^previous=//p' "$marker" | head -n 1)
  backup_done=$(sed -n 's/^backup=//p' "$marker" | head -n 1)
  # What the marker holds is shown and compared, never run: printable text only, and a backup that
  # is a folder of this installation's backups, still there (else it is taken again).
  case "$installed$installed_from$installed_state$previous$backup_done" in
    *[![:print:]]*) fail "$marker holds something else than what this script writes: check it" ;;
  esac
  case "$backup_done" in
    "") ;;
    backups/before-*) [ -d "$dir/$backup_done" ] || backup_done="" ;;
    *) fail "$marker names a backup outside $dir/backups: check it" ;;
  esac
  # The same release again, or the same images again, or a checkout built here again.
  if [ "$installed_from" = "$from" ] && [ "$installed" = "$label" ]; then
    same=1
  elif [ -n "$previous" ] && [ -z "$upgrade" ]; then
    fail "an upgrade of Libredi $previous to $installed is under way in $dir: to move it to the $origin instead, run again with --upgrade"
  elif [ -z "$previous" ] && [ "${installed_state:-complete}" != complete ]; then
    : # a first installation that did not finish: it starts again, with these files
  elif [ -z "$upgrade" ]; then
    fail "Libredi $installed ($installed_from) is installed in $dir: to replace it with the $origin, run again with --upgrade (docs/upgrades.md)"
  fi
elif [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
  # What an installation keeps apart to start again on another machine (docs/disaster-recovery.md):
  # its .env, its configuration folder and its own changes. A folder of only those is installed
  # with them, to restore a backup into; anything else is not an installation.
  for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    case "${entry##*/}" in
      .env | config | compose.override.yaml | tls-extra.caddy) ;;
      *) fail "$dir exists and is not a Libredi installation: choose another --dir" ;;
    esac
  done
  if [ ! -f "$dir/.env" ] || ! grep -q '^POSTGRES_PASSWORD=.' "$dir/.env"; then
    fail "$dir exists and is not a Libredi installation: choose another --dir"
  fi
  # Your own files and folders, nothing else: install.sh writes .env, the stack reads the rest,
  # and compose.override.yaml is code that Docker runs.
  odd=$(find "$dir" \( ! -type f ! -type d \) -o \( -type f -links +1 \) | head -n 3) ||
    fail "cannot read $dir"
  [ -z "$odd" ] ||
    fail "the kept settings in $dir hold links or special files: copy the files themselves ($odd)"
  foreign=$(find "$dir" ! -user "$(id -u)" | head -n 3) || fail "cannot read $dir"
  [ -z "$foreign" ] ||
    fail "the kept settings in $dir must be your own files: give them to $(id -un) first ($foreign)"
  run chmod 600 "$dir/.env"
  token_done=kept
  echo "    $dir holds the .env and configuration of an earlier installation: installing with them"
fi
# The kept settings of a lost machine: only PostgreSQL starts, for the restore, until restore.sh
# says it is done (state=complete). Anything that takes files would take partners' files into a
# database that the restore then replaces. Not an upgrade under way on a machine recovered before
# (its marker says what it replaces): its database is the good one.
recovery=""
if [ "$token_done" = kept ] && [ "$installed_state" != complete ] && [ -z "$previous" ]; then
  recovery=1
fi
[ -n "$installed" ] || [ -z "$upgrade" ] || fail "--upgrade needs an installation in $dir"
# Whether version $1 comes before version $2, in the order of Semantic Versioning: 1.0.0-rc.1 comes
# before 1.0.0, rc.2 before rc.10 (sort -V gets both wrong).
version_before() {
  awk -v a="${1#v}" -v b="${2#v}" '
    function numeric(x) { return x ~ /^[0-9]+$/ }
    function compare(x, y,   xc, yc, xp, yp, xs, ys, n, m, i) {
      xc = x; xp = ""; if (index(x, "-")) { xc = substr(x, 1, index(x, "-") - 1); xp = substr(x, index(x, "-") + 1) }
      yc = y; yp = ""; if (index(y, "-")) { yc = substr(y, 1, index(y, "-") - 1); yp = substr(y, index(y, "-") + 1) }
      split(xc, xs, "."); split(yc, ys, ".")
      for (i = 1; i <= 3; i++) if (xs[i] + 0 != ys[i] + 0) return xs[i] + 0 < ys[i] + 0 ? -1 : 1
      if (xp == yp) return 0
      if (xp == "") return 1
      if (yp == "") return -1
      n = split(xp, xs, "."); m = split(yp, ys, ".")
      for (i = 1; i <= n && i <= m; i++) {
        if (xs[i] == ys[i]) continue
        if (numeric(xs[i]) && numeric(ys[i])) return xs[i] + 0 < ys[i] + 0 ? -1 : 1
        if (numeric(xs[i])) return -1
        if (numeric(ys[i])) return 1
        return xs[i] < ys[i] ? -1 : 1
      }
      return n < m ? -1 : (n > m ? 1 : 0)
    }
    BEGIN { exit !(compare(a, b) < 0) }'
}
# A release is never replaced by an older one unless asked: its images would run on a database
# that the newer one migrated forward (docs/upgrades.md, rolling back).
case "$installed_from:$installed" in
  release:v*)
    if [ -z "$same" ] && [ -n "$version" ] && version_before "$version" "$installed" && [ -z "$allow_downgrade" ]; then
      fail "Libredi $installed is installed in $dir, and $version is older: an older version cannot run on the database of a newer one. Roll back: restore a backup of $version with scripts/restore.sh, which sets the newer database aside, then run this again with --allow-downgrade (docs/upgrades.md, \"Rolling back\")"
    fi
    ;;
esac

# Compose takes a variable of the shell before the one of .env. The files, the services and the images
# of an installation are those that .env says, whatever whoever runs this has in their environment.
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_DISABLE_ENV_FILE LIBREDI_VERSION
for image in $release_images; do
  unset "LIBREDI_DIGEST_$(printf '%s' "$image" | tr '[:lower:]' '[:upper:]')"
done

# The Compose project: one per installation, since its name is the one of the containers and of the
# volumes. The name of .env, of --project, else the one of compose.yaml.
kept_project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$dir/.env" 2>/dev/null | tail -n 1 | tr -d "\"'")
# A first run that stopped before .env had the name left it in the marker.
[ -n "$kept_project" ] || [ -z "$installed" ] ||
  kept_project=$(sed -n 's/^project=//p' "$marker" | head -n 1)
wanted_project=${project:-${COMPOSE_PROJECT_NAME:-${kept_project:-libredi}}}
if [ -n "$installed" ] && [ "$wanted_project" != "${kept_project:-libredi}" ]; then
  fail "the installation in $dir is the project ${kept_project:-libredi}, whose volumes hold its data, not $wanted_project (--project, or COMPOSE_PROJECT_NAME in the environment)"
fi
# For every Compose command of this run, whether .env has it yet or not.
project_name=$wanted_project
if [ "$project_name" != libredi ]; then
  COMPOSE_PROJECT_NAME=$project_name
  export COMPOSE_PROJECT_NAME
fi
# Until a first installation is complete, another one may have the name: the run that stopped may
# have looked before it was there.
if [ -z "$installed" ] || { [ "${installed_state:-complete}" != complete ] && [ -z "$previous" ]; }; then
  folders=$(docker ps --all --filter "label=com.docker.compose.project=$project_name" \
    --format '{{.Label "com.docker.compose.project.working_dir"}}') ||
    fail "cannot list the containers of this machine, so cannot tell whether another installation has the project $project_name"
  elsewhere=$(printf '%s\n' "$folders" | grep -v -e '^$' | grep -vxF -e "$dir" | sort -u | head -n 1)
  [ -z "$elsewhere" ] ||
    fail "the project $project_name already runs on this machine, from $elsewhere: this installation would take its containers and its data over. Give it a name of its own with --project, such as --project libredi-test, and another --port"
  # A database kept by an earlier installation has the passwords of its .env: a new .env would not
  # open it, and the services would never start.
  volumes=$(docker volume ls --quiet --filter "name=${project_name}_postgres-data") ||
    fail "cannot list the volumes of this machine, so cannot tell whether an earlier installation left its database"
  if [ ! -f "$dir/.env" ] && printf '%s\n' "$volumes" | grep -qxF -e "${project_name}_postgres-data"; then
    fail "the volume ${project_name}_postgres-data holds the database of an earlier installation, whose passwords are in its .env: put that .env (and config/) in $dir to install with them (docs/disaster-recovery.md), give another --project, or, if nothing of it is needed, remove the volume yourself"
  fi
fi

# An upgrade starts here, or goes on (even towards another version: what it replaces, and the
# backup of that, stay): the backup of the version it replaces comes before the start.
if [ -n "$installed" ] && [ -z "$same" ] && [ -z "$previous" ] &&
  [ "${installed_state:-complete}" = complete ]; then
  previous="$installed ($installed_from)"
  backup_done=""
fi
# A rotation that stopped can have left .env with passwords that PostgreSQL does not have yet, or the
# other way round: the services would not start.
rotation=$(find "$dir/.rotation" -mindepth 1 -maxdepth 1 -type f ! -name lock ! -name replicas ! -name '*.new' 2>/dev/null | sed 's|.*/||' | sort | head -n 1)
again=$(sed -n 's/^COMMAND=//p' "$dir/.rotation/$rotation" 2>/dev/null | head -n 1)
[ -z "$rotation" ] ||
  fail "a rotation of the secrets of $dir did not end: run scripts/rotate.sh ${again:-$rotation} there again first (docs/security-operations.md#rotations)"
# Towards the version that runs, when an upgrade that stopped half-way is given up.
given_up=""
[ "$label ($from)" != "$previous" ] || given_up=1
# Towards an older release, on a database that restore.sh took back to it (docs/upgrades.md,
# "Rolling back"): the services of the newer one do not start on it again, whatever happens.
downgrade=""
again="Libredi $previous is started again"
still="Libredi $previous still runs"
case "$version:$previous" in
  v*:v*" (release)")
    if version_before "$version" "${previous%% (*}"; then
      downgrade=1
      again="the services stay stopped, since the database may be the one of $version already"
      still="leave the services stopped: started now, they would run on the database restored for $version"
    fi
    ;;
esac
if [ -n "$previous" ] && [ -z "$backup_done" ]; then
  if [ -n "$backup_recipients" ]; then
    [ -r "$backup_recipients" ] || fail "--backup-recipients $backup_recipients cannot be read"
    backup_recipients=$(absolute "$backup_recipients")
  elif [ -z "$backup_plaintext" ]; then
    fail "the upgrade from Libredi $previous backs up first, encrypted: give --backup-recipients <file of age public keys> (docs/backup.md), or --backup-plaintext"
  fi
  if [ -n "$backup_sign_key" ]; then
    [ -r "$backup_sign_key" ] || fail "--backup-sign-key $backup_sign_key cannot be read"
    backup_sign_key=$(absolute "$backup_sign_key")
  fi
  if [ -n "$backup_identity" ]; then
    [ -r "$backup_identity" ] || fail "--backup-identity $backup_identity cannot be read"
    backup_identity=$(absolute "$backup_identity")
  fi
fi

# Records what is installed, and how far the installation went: a run that fails after the files
# are copied leaves state=incomplete, and the next run takes it up again.
write_marker() {
  [ -z "$dry" ] || return 0
  # Beside, then renamed: cut short, a marker without `previous` would let the next run upgrade
  # with no check and no backup.
  {
    printf 'version=%s\nfrom=%s\nstate=%s\n' "$label" "$from" "$1"
    [ "$project_name" = libredi ] || printf 'project=%s\n' "$project_name"
    [ -z "$token_done" ] || printf 'token=%s\n' "$token_done"
    [ -z "$previous" ] || printf 'previous=%s\n' "$previous"
    [ -z "$backup_done" ] || printf 'backup=%s\n' "$backup_done"
  } >"$marker.new"
  mv -f "$marker.new" "$marker"
}

# --- 3. The files ---------------------------------------------------------------------------------

work=$(mktemp -d)
# The services stopped for the backup of an upgrade start again if the run ends before the backup
# is taken: interrupted, or failed.
stopped=""
# shellcheck disable=SC2329 # run by the trap below
cleanup() {
  rm -rf "$work"
  if [ -n "$stopped" ] && [ -z "$backup_done" ]; then
    # shellcheck disable=SC2086 # a list of services
    if (cd "$dir" && docker compose start $stopped) >/dev/null 2>&1; then
      echo "install: the services stopped for the backup ($stopped) were started again" >&2
    else
      echo "install: start the services stopped for the backup again: docker compose start $stopped, in $dir" >&2
    fi
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
chmod 700 "$work"

# Before a version replaces another, or takes over from a run that stopped: refuses one whose
# files, in $1, do not know every migration of the database. Its services would start on tables they
# do not know, and migrations never run backwards: going back is the restore of a backup first
# (docs/upgrades.md, "Rolling back").
check_migrations() {
  [ -n "$previous" ] || return 0
  newest=$(find "$1/packages/db/migrations" -name '[0-9]*_*.sql' 2>/dev/null |
    sed -n 's|^.*/0*\([1-9][0-9]*\)_[^/]*$|\1|p' | sort -n | tail -n 1)
  [ -n "$newest" ] ||
    fail "the $origin has no migrations (packages/db/migrations) to compare with the database's: is it whole? Nothing was changed"
  applied=$(cd "$dir" && docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --quiet --tuples-only --no-align \
    --command="SELECT coalesce(max(version), 0) FROM libredi_migrations.applied" </dev/null 2>/dev/null) ||
    applied=""
  case "$applied" in
    '' | *[!0-9]*)
      # The same version again, after its backup: a start that failed may have left PostgreSQL down.
      [ -z "$same" ] || [ -z "$backup_done" ] || return 0
      fail "cannot read the migrations of the database: is PostgreSQL running (docker compose ps, in $dir)? Nothing was changed"
      ;;
  esac
  [ "$applied" -le "$newest" ] ||
    fail "the database has the migration $applied, and the $origin knows them up to $newest: restore a backup of that version first, with scripts/restore.sh (docs/upgrades.md, \"Rolling back\"). Nothing was changed"
}

# Unpacks the files that come on the input into --dir, as new files in place of the old ones: cp
# would write in them, and a script that runs meanwhile (the backup of the night) goes on with the one
# it has open. The folder itself keeps its mode, which the archive has too: yours may be closed.
unpack() {
  mode=$(stat -c %a "$dir")
  tar -C "$dir" -xf - || return 1
  chmod "$mode" "$dir"
}

# The checks of the new version, whose files are in $1, on the data of the running one (docs/upgrades.md,
# "Checks before an upgrade"): what it would refuse is fixed while the old version runs, before a file of
# the installation changes, and before anything is built, pulled or stopped. Not when going back: what the
# older version would refuse, the newer one took, and a restore has brought its own data back. Nor when an
# upgrade that stopped half-way is given up: the data is that of the version that runs.
check_data() {
  [ -n "$previous" ] && [ -z "$backup_done" ] && [ -z "$downgrade$given_up" ] || return 0
  step "Checking the data of Libredi $previous against the $origin"
  if [ -n "$dry" ]; then
    echo "    would run the checks before an upgrade of the $origin (scripts/check-upgrade.sh) on the running stack"
    return 0
  fi
  if [ ! -f "$1/scripts/check-upgrade.sh" ]; then
    echo "    the $origin has no checks before an upgrade"
    return 0
  fi
  checked=0
  # On this installation's stack, whatever LIBREDI_STACK_DIR the caller's environment has.
  LIBREDI_STACK_DIR="$dir" sh "$1/scripts/check-upgrade.sh" || checked=$?
  case "$checked" in
    0) ;;
    1)
      [ -n "$accept_checks" ] ||
        fail "the $origin would refuse what is listed above. $still: fix it, then run this command again (none of its files changed; docs/upgrades.md, \"Checks before an upgrade\"). If all of it is past and cannot be fixed, such as a test file received from no partner, run it again with --accept-checks"
      echo "    going on with what is listed above, as --accept-checks says"
      ;;
    *) fail "cannot run the checks before an upgrade on the database: is PostgreSQL running (docker compose ps)? Nothing was changed; $still" ;;
  esac
}

# --- The signatures -------------------------------------------------------------------------------

oidc_issuer=https://token.actions.githubusercontent.com
signature_help="The output above says why: a network that does not reach ghcr.io or Sigstore (*.sigstore.dev), or something that is not ours (docs/install.md, \"Signatures\")"
# The files to check: the only folder the container sees, readable by its user, in one that only you
# can open.
mkdir -m 755 "$work/signed"
# Runs cosign, which needs no right: the images are public. What it writes on the standard error is
# shown only when it fails, without control characters, as it may quote what a server answered.
cosign() {
  docker run --rm --read-only --tmpfs /tmp --env HOME=/tmp --user 65532:65532 --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 256 --volume "$work/signed:/signed:ro" \
    "$cosign_image" "$@" 2>"$work/cosign.log" ||
    { tr -cd '\n\t -~' <"$work/cosign.log" >&2; return 1; }
}
# Checks that the images to run were signed by the workflow that builds them, for this version (or on
# main, for the images of a tag of main), and writes their digests to $work/digests, one setting of
# .env for each: compose.images.yaml runs that very digest, so that a tag that moves after the check,
# or later, changes nothing. With --skip-signatures, the settings are empty: the images run by tag.
check_images() {
  : >"$work/digests"
  if [ -n "$dry" ] && [ -z "$skip_signatures" ]; then
    echo "    would check the signature of each image $image_tag, and run it by its digest"
    return
  fi
  # A tag of a release is signed once, for that version. Every build of main is signed by main: with
  # --images, an old build cannot be told from the last one.
  if [ -n "$images" ]; then signed_ref=refs/heads/main; else signed_ref=refs/tags/$version; fi
  [ -n "$skip_signatures" ] || echo "    with cosign, in a container: the first time, its image is pulled"
  for image in $release_images; do
    digest=""
    if [ -z "$skip_signatures" ]; then
      reference="$registry/libredi-$image:$image_tag"
      cosign verify "$reference" --output json --certificate-oidc-issuer "$oidc_issuer" \
        --certificate-identity "https://github.com/$repository/.github/workflows/images.yml@$signed_ref" \
        >"$work/$image.json" ||
        fail "could not check that $reference is signed by $repository's images workflow: nothing was pulled or started. $signature_help"
      # One digest, however many signatures: the one cosign read behind the tag and checked.
      digest=$(grep -o '"docker-manifest-digest": *"sha256:[0-9a-f]\{64\}"' "$work/$image.json" |
        sed 's/.*"\(sha256:[0-9a-f]*\)"/@\1/' | sort -u)
      [ "$(printf '%s\n' "$digest" | grep -c '^@sha256:')" -eq 1 ] ||
        fail "cosign checked $reference, but did not say one digest: nothing was pulled or started"
    fi
    printf 'LIBREDI_DIGEST_%s=%s\n' "$(printf '%s' "$image" | tr '[:lower:]' '[:upper:]')" "$digest" >>"$work/digests"
  done
  if [ -n "$skip_signatures" ]; then
    echo "    the signatures of the images were NOT checked (--skip-signatures)"
  else
    echo "    the images $image_tag are signed by $repository's images workflow: they run by digest"
  fi
}

# Copies the files of a release or of a checkout into --dir. What the installation keeps (.env, the
# configuration and the data, the admin token) is not in either, so it is never overwritten.
install_files() {
  if [ -n "$source_dir" ]; then
    run mkdir -p "$dir"
    if [ -n "$dry" ]; then
      check_data "$source_dir"
      echo "    would copy the files of $source_dir into $dir"
    else
      check_migrations "$source_dir"
      check_data "$source_dir"
      tar -C "$source_dir" --exclude=.git --exclude=node_modules --exclude=.env --exclude=./data \
        --exclude=./config --exclude=./backups --exclude=./.claude --exclude=first-admin-token \
        --exclude=./compose.override.yaml --exclude=./tls-extra.caddy \
        -cf - . | unpack
    fi
    return
  fi
  # The files of the release, made and signed by .github/workflows/bundle.yml (docs/ci-cd.md).
  base="https://github.com/$repository/releases/download/$version"
  archive="libredi-$image_tag.tar.gz"
  if [ -n "$dry" ]; then
    check_data ""
    echo "    would download $base/$archive, check it against SHA256SUMS and its signature,"
    echo "    and copy its files into $dir"
    return
  fi
  for file in "$archive" SHA256SUMS SHA256SUMS.sigstore.json; do
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --max-time 300 --output "$work/$file" "$base/$file" ||
      fail "cannot download $file of $version from $base: is it a release of $repository?"
  done
  expected=$(awk -v name="$archive" '$2 == name { print $1 }' "$work/SHA256SUMS")
  actual=$(sha256sum "$work/$archive" | cut -d ' ' -f 1)
  [ -n "$expected" ] && [ "$actual" = "$expected" ] ||
    fail "$archive does not match SHA256SUMS (${actual} instead of ${expected:-nothing}): not installed"
  # SHA256SUMS comes from the same release: its signature says who made it, the workflow that
  # builds the releases of this repository, certified by Sigstore.
  if [ -n "$skip_signatures" ]; then
    echo "    $archive matches SHA256SUMS, whose signature was NOT checked (--skip-signatures)"
  else
    cp "$work/SHA256SUMS" "$work/SHA256SUMS.sigstore.json" "$work/signed/"
    chmod 644 "$work/signed"/*
    cosign verify-blob --bundle /signed/SHA256SUMS.sigstore.json \
      --certificate-oidc-issuer "$oidc_issuer" \
      --certificate-identity "https://github.com/$repository/.github/workflows/bundle.yml@refs/heads/main" \
      --certificate-github-workflow-repository "$repository" \
      --certificate-github-workflow-trigger workflow_dispatch \
      /signed/SHA256SUMS >/dev/null ||
      fail "could not check that SHA256SUMS of $version is signed by $repository's release workflow: not installed. $signature_help"
    echo "    $archive matches SHA256SUMS, signed by $repository's release workflow"
  fi
  mkdir "$work/bundle"
  # Run by root, tar would give the files the owners and the modes of the archive.
  tar -xzf "$work/$archive" -C "$work/bundle" --strip-components=1 --no-same-owner --no-same-permissions
  [ -f "$work/bundle/compose.yaml" ] && [ -f "$work/bundle/compose.images.yaml" ] ||
    fail "$version has no compose.images.yaml: this script installs releases from v1.0.0-rc.1 on"
  check_migrations "$work/bundle"
  check_data "$work/bundle"
  mkdir -p "$dir"
  # The checks before an upgrade are those of this version only: a newer one's, left there when going
  # back, would run on tables it does not have.
  for check in "$dir"/scripts/upgrade-checks/*.sql; do
    [ ! -f "$check" ] || [ -f "$work/bundle/scripts/upgrade-checks/${check##*/}" ] || rm -f "$check"
  done
  tar -C "$work/bundle" -cf - . | unpack
}

if [ -z "$same" ] || [ "$from" = source ] || [ "${installed_state:-complete}" != complete ]; then
  step "Getting the files of the $origin into $dir"
  install_files
  write_marker incomplete
  # From here until .env names the new version, Compose would give the old images the new files.
  [ -n "$downgrade$given_up" ] || still="$still (but no \`docker compose up\` in $dir until this has passed: it has the files of the new version)"
else
  step "The files of Libredi $version are already in $dir"
fi

# --- 4. The configuration -------------------------------------------------------------------------

# A setting of .env: the last line that sets it.
env_get() { sed -n "s/^$1=//p" "$dir/.env" 2>/dev/null | tail -n 1; }
# Writes the settings of a file (NAME=value lines) to .env (mode 600), all at once: in place of the
# lines that set them, or at the end. The values are never shown.
env_write() {
  (
    umask 077
    awk '{ name = $0; sub(/=.*/, "", name) }
      NR == FNR { names[++n] = name; line[name] = $0; next }
      !(name in line) { print; next }
      !(name in done) { print line[name]; done[name] = 1 }
      END { for (i = 1; i <= n; i++) if (!(names[i] in done)) print line[names[i]] }' \
      "$1" "$dir/.env" >"$work/env"
    # Replaced at once, never truncated: a failed write cannot lose the passwords.
    cp "$work/env" "$dir/.env.new"
    mv -f "$dir/.env.new" "$dir/.env"
  )
}
# Sets a setting of .env, unless it has that value already.
env_set() {
  [ "$(env_get "$1")" != "$2" ] || return 0
  if [ -n "$dry" ]; then
    echo "    would set $1 in .env"
    return
  fi
  (umask 077 && printf '%s=%s\n' "$1" "$2" >"$work/setting")
  env_write "$work/setting"
}
# The images to run, in .env: their version and the digests that check_images wrote, in one write, so
# that a run that stops here never leaves one version with the digests of another.
set_images() {
  if [ -n "$dry" ]; then
    env_set LIBREDI_VERSION "$image_tag"
    return
  fi
  { printf 'LIBREDI_VERSION=%s\n' "$image_tag" && cat "$work/digests"; } >"$work/images"
  env_write "$work/images"
}
random_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

step "Preparing .env"
if [ -n "$dry" ]; then
  if [ -f "$dir/.env" ]; then
    echo "    would run scripts/init-env.sh, which keeps .env and adds the settings it lacks"
  else
    echo "    would run scripts/init-env.sh: .env with random passwords and a bootstrap admin token"
  fi
else
  # Random passwords, the bootstrap admin token, the folders: never printed, never overwritten.
  sh "$dir/scripts/init-env.sh"
  chmod 600 "$dir/.env"
fi
if [ -z "$(env_get SFTPGO_DB_PASSWORD)" ]; then
  # Read when PostgreSQL first starts: set now, so that the SFTP gateway can be turned on later.
  env_set SFTPGO_DB_PASSWORD "$(random_hex 24)"
fi
# The changes of this installation to the services (a port, a setting of the SFTP gateway...): a file
# of its own, which no release contains, so that an upgrade keeps it. Docker Compose reads it last.
override="$dir/compose.override.yaml"
if [ ! -f "$override" ]; then
  if [ -n "$dry" ]; then
    echo "    would create compose.override.yaml, for the changes of this installation"
  else
    cat >"$override" <<'EOF'
# The changes of this installation to compose.yaml: a port, a setting of the SFTP gateway... It is
# read last, and no release contains it, so an upgrade keeps it (docs/install.md).
services: {}
EOF
  fi
fi
# The files added to COMPOSE_FILE by hand (compose.shadow.yaml, compose.monitoring.yaml, one of your
# own) stay, between the release's and compose.override.yaml, in their order: a run of this script
# or an upgrade that dropped one would take an installation out of shadow mode (docs/pilot.md), or
# stop its monitoring, without a word.
added=$(env_get COMPOSE_FILE | tr -d "\"'" | tr ':' '\n' | awk 'NF && !seen[$0]++ &&
  $0 != "compose.yaml" && $0 != "compose.images.yaml" && $0 != "compose.override.yaml" { printf "%s:", $0 }')
[ -z "$added" ] || echo "    COMPOSE_FILE keeps $(printf '%s' "${added%:}" | tr ':' ' ')"
if [ -n "$build" ]; then
  env_set COMPOSE_FILE "compose.yaml:${added}compose.override.yaml"
else
  # Every `docker compose` in this folder then runs the published images of this version; during
  # an upgrade, only once the old version is backed up: until then, a `docker compose up` or a
  # restart of the machine runs the old images, which cannot migrate the database forward.
  env_set COMPOSE_FILE "compose.yaml:compose.images.yaml:${added}compose.override.yaml"
  # Going back, at once: the database is the older version's already, and a `docker compose up` of
  # the newer one would migrate it forward again.
  if [ -z "$previous" ] || [ -n "$backup_done" ] || [ -n "$downgrade" ]; then
    step "Checking the signatures of the images $image_tag"
    check_images
    set_images
  fi
fi
[ -z "$port" ] || env_set LIBREDI_PORT "$port"
# The name this first run used, when it is not the one of compose.yaml: every later command, from cron
# for example, must find the same containers and volumes.
if [ "$project_name" != libredi ]; then
  env_set COMPOSE_PROJECT_NAME "$project_name"
fi

profiles=$(env_get COMPOSE_PROFILES)
add_profile() {
  case ",$profiles," in *",$1,"*) ;; *) profiles=${profiles:+$profiles,}$1 ;; esac
}
if [ -n "$domain" ]; then
  add_profile tls
  env_set LIBREDI_DOMAIN "$domain"
  # Let's Encrypt must reach the port 80 of this machine.
  env_set LIBREDI_TLS_BIND 0.0.0.0
fi
if [ -n "$email" ]; then
  if [ -n "$dry" ]; then
    echo "    would write tls-extra.caddy (the address for Let's Encrypt) and set LIBREDI_TLS_EXTRA"
  else
    printf '# Written by scripts/install.sh --email: the address Let'\''s Encrypt writes to.\nemail %s\n' \
      "$email" >"$dir/tls-extra.caddy"
  fi
  env_set LIBREDI_TLS_EXTRA ./tls-extra.caddy
fi
# The HTTPS proxy reads it as root without any capability, so as anyone would: one that only its
# owner may read (written under a strict umask, or kept from a lost machine) stops its start. The
# one written above holds an address and nothing else; one of your own may hold a secret, which is
# yours to open.
if [ -f "$dir/tls-extra.caddy" ]; then
  if head -n 1 "$dir/tls-extra.caddy" | grep -q '^# Written by scripts/install.sh --email'; then
    run chmod 644 "$dir/tls-extra.caddy"
  elif [ -z "$(find "$dir/tls-extra.caddy" -perm -004)" ]; then
    echo "install: the HTTPS proxy cannot read $dir/tls-extra.caddy, which only its owner may read: chmod 644 it, or the proxy does not start (any user of this machine can read it then)" >&2
  fi
fi
[ -z "$sftp" ] || add_profile sftp
[ -z "$profiles" ] || env_set COMPOSE_PROFILES "$profiles"

# Compose reads all that it will run now, while nothing is stopped: an override that names what this
# version no longer has (a network, a service) would otherwise stop the start, after the backup.
if [ -z "$dry" ]; then
  (cd "$dir" && docker compose config --quiet) ||
    fail "Docker Compose refuses the configuration, as it says above: most often compose.override.yaml names something that this version does not have (docs/upgrades.md). Nothing was stopped nor started: fix it, then run this again"
fi

# --- 5. Start -------------------------------------------------------------------------------------

compose() {
  if [ -n "$dry" ]; then
    echo "    would run: docker compose $*, in $dir"
  else
    (cd "$dir" && docker compose "$@")
  fi
}
# Runs a command with the images of the new version: their digests too, once their signatures are
# checked. The file holds the settings that check_images wrote, names and digests only.
with_new_images() {
  (
    export LIBREDI_VERSION="$image_tag"
    set -a
    # shellcheck source=/dev/null
    [ ! -f "$work/digests" ] || . "$work/digests"
    set +a
    "$@"
  )
}
# An upgrade (docs/upgrades.md): the old version runs while the new images are fetched; then the
# services that take files stop, and the backup, with the scripts of the new version, is the last
# state of the old one. If it fails, those services start again and nothing is migrated.
if [ -n "$previous" ] && [ -z "$backup_done" ]; then
  if [ -n "$build" ]; then
    step "Building the images of the new version, while Libredi $previous runs"
    compose build || fail "the images did not build: $still"
  else
    if [ ! -f "$work/digests" ]; then
      step "Checking the signatures of the images $image_tag"
      check_images
    fi
    step "Pulling the images $image_tag, while Libredi $previous runs"
    # The new version for this command only: .env keeps the old one until the backup is taken.
    with_new_images compose pull --quiet ||
      fail "cannot pull the images $image_tag: $still"
  fi
  # How long the migrations of the new version would hold the large tables, asked of its own image
  # while the old one runs: over the limit, its `migrate` would refuse once everything is stopped
  # (docs/upgrades.md). Asked from the network of PostgreSQL's container: the networks of the new
  # version are not there yet.
  step "Asking the $origin how long its migrations hold the tables"
  if [ -n "$dry" ]; then
    echo "    would run its migrate --plan, which changes nothing"
  else
    plan_image=$(cd "$dir" && with_new_images docker compose config --images migrate |
      grep -E '(/libredi-api:[^/]*|-migrate)$' | head -n 1)
    [ -n "$plan_image" ] || fail "cannot tell the image of the migrations: $still"
    # An image from before --plan would take it for nothing, and migrate for good: never asked.
    knows=0
    docker run --rm --network none --entrypoint grep "$plan_image" -q -e '--plan' dist/migrate.js || knows=$?
    planned=0
    case "$knows" in
      0)
        database=$(cd "$dir" && docker compose ps --quiet postgres)
        # The password through the environment, never on a command line.
        PGPASSWORD=$(env_get POSTGRES_PASSWORD) docker run --rm --network "container:$database" \
          --read-only --cap-drop ALL --security-opt no-new-privileges:true --env PGPASSWORD \
          --env LIBREDI_DATABASE_URL=postgres://libredi@127.0.0.1:5432/libredi \
          --env "LIBREDI_MIGRATE_MAX_WAIT_SECONDS=$(env_get LIBREDI_MIGRATE_MAX_WAIT_SECONDS)" \
          "$plan_image" node dist/migrate.js --plan || planned=$?
        ;;
      1) echo "    it cannot say: a version from before migrate --plan" ;;
      *) planned=$knows ;;
    esac
    case "$planned" in
      0) ;;
      1) fail "the migrations of the $origin cannot start, for the reason above. Nothing was stopped; $still. To accept the time they take, set LIBREDI_MIGRATE_MAX_WAIT_SECONDS in .env, then run this again" ;;
      *) fail "cannot ask the $origin what its migrations would do (exit $planned). Nothing was stopped; $still" ;;
    esac
  fi
  # Whether its connectors would start with the configuration of this installation, which can hold what
  # a newer version refuses: asked now, as they would say it once the database is migrated.
  step "Asking the $origin whether its connectors would start with your configuration"
  if [ -n "$dry" ]; then
    echo "    would run their check-config, which calls no partner and changes nothing"
  else
    asked=$(cd "$dir" && with_new_images docker compose config --images connectors |
      grep -E '(/libredi-connectors[:@][^/]*|-connectors)$' | head -n 1)
    [ -n "$asked" ] || fail "cannot tell the image of the connectors: $still"
    # Older connectors take it for nothing, and start: asked first without a configuration nor a network,
    # where they have nothing to do until the time runs out.
    if ! timeout -k 5 15 docker run --rm --network none "$asked" check-config 2>/dev/null </dev/null |
      grep -q '^CONNECTORS_CONFIG names no configuration'; then
      echo "    they cannot say: a version from before check-config"
    else
      # With all that Compose gives them, your override included, but the network: PostgreSQL's own, since
      # those of the new version are not there yet. In a project of its own, next to the one that runs.
      cat >"$work/check-config.yaml" <<EOF
services:
  connectors:
    image: "$asked"
    build: !reset null
    network_mode: "container:$(cd "$dir" && docker compose ps --quiet postgres)"
    networks: !reset null
    depends_on: !reset null
EOF
      (cd "$dir" && with_new_images env COMPOSE_FILE="$(env_get COMPOSE_FILE):$work/check-config.yaml" \
        timeout -k 10 120 docker compose --project-name "$project_name-check" run --rm --no-deps -T connectors check-config) \
        >"$work/check-config" 2>"$work/check-config.err" </dev/null || true
      sed -n 's/^./    &/p' "$work/check-config"
      # By what they say: Compose ends with 1 too, when it could not ask.
      if grep -q '^The connectors would not start' "$work/check-config"; then
        [ -n "$accept_connectors" ] ||
          fail "the connectors of the $origin would not start as they should, for what is listed above. Nothing was stopped; $still: fix it in the configuration (docs/connectors.md#checking-a-configuration), then run this again. --accept-connectors goes on all the same: partners' files then wait until it is fixed"
        echo "    going on with what is listed above, as --accept-connectors says"
      elif ! grep -q '^OK: ' "$work/check-config"; then
        echo "    they did not answer: $(grep . "$work/check-config.err" | tail -n 1 | cut -c1-200)"
      fi
    fi
  fi
  takers="api worker connectors"
  case ",$(env_get COMPOSE_PROFILES)," in *,sftp,*) takers="$takers sftp-gateway" ;; esac
  backup_dir="backups/before-${version:-${images:-source}}-$(date -u +%Y%m%dT%H%M%SZ)"
  # As compose.yaml: a setting that is empty, or not there, is ./data/archive.
  archive_path=$(env_get LIBREDI_ARCHIVE_PATH)
  archive_path=${archive_path:-./data/archive}
  case "$archive_path" in /*) archive_folder=$archive_path ;; *) archive_folder=$dir/$archive_path ;; esac
  if [ -n "$backup_recipients" ]; then
    set -- --recipients "$backup_recipients"
  else
    set -- --plaintext
  fi
  [ -z "$backup_sign_key" ] || set -- "$@" --sign-key "$backup_sign_key"
  set -- "$@" --out "$backup_dir"
  # Empty, no file came in yet. One that is not there (a disk not mounted) stops the backup.
  if [ -d "$archive_folder" ] && [ -z "$(ls -A "$archive_folder")" ]; then
    echo "    the archive is empty: nothing of it to back up"
  else
    set -- "$@" --archive "$archive_path"
  fi
  step "Stopping the services that take files ($takers), and backing up Libredi $previous"
  # From here until the backup is taken, the end of the run (a failure, Ctrl-C) starts them again.
  [ -n "$dry" ] || [ -n "$downgrade" ] || stopped=$takers
  # shellcheck disable=SC2086 # $takers is a list of services
  compose stop $takers || fail "cannot stop $takers (docker compose ps, in $dir, says which still run): nothing was migrated"
  if [ -n "$dry" ]; then
    echo "    would run: scripts/backup.sh $*, in $dir"
  else
    # Only you may read the folder of the backups (backup.sh keeps each backup to you too).
    (umask 077 && mkdir -p "$dir/backups") && chmod 700 "$dir/backups"
    (cd "$dir" && sh scripts/backup.sh "$@") ||
      fail "the backup failed, so nothing was migrated: $again; fix the backup and run this again"
    [ -z "$backup_plaintext" ] ||
      echo "    the backup is not encrypted: keep it on this machine, and delete it once the new version is proven"
  fi
  # The backup is checked before anything is migrated: restored into a throw-away database when
  # it can be read here (plaintext, or with the private key); else its checksums.
  if [ -n "$backup_plaintext" ] || [ -n "$backup_identity" ]; then
    step "Checking the backup: restoring it into a throw-away database"
    set --
    [ -z "$backup_identity" ] || set -- --identity "$backup_identity"
    if [ -n "$dry" ]; then
      echo "    would run: scripts/verify-backup.sh $backup_dir $*, in $dir"
    else
      (cd "$dir" && sh scripts/verify-backup.sh "$backup_dir" "$@") ||
        fail "the backup does not restore, so nothing was migrated: $again; see why above"
    fi
  else
    step "Checking the checksums of the backup (give --backup-identity to restore it as a check)"
    if [ -z "$dry" ]; then
      (cd "$dir/$backup_dir" && sha256sum -c SHA256SUMS >/dev/null) ||
        fail "the backup is damaged, so nothing was migrated: $again"
      echo "    the backup was not restored here: its private key is not on this machine. Check it with"
      echo "    scripts/verify-backup.sh where the key is, before you rely on it."
    fi
  fi
  backup_done=$backup_dir
  stopped=""
  pulled=1
  write_marker incomplete
  # Now the new version: the next `docker compose up` runs it, and migrates.
  [ -n "$build" ] || set_images
fi

if [ -n "$recovery" ]; then
  step "Preparing the restore: PostgreSQL only, nothing that takes files"
  if [ -n "$build" ]; then
    compose build --quiet || fail "the images did not build: the output above says why"
  else
    compose pull --quiet || fail "cannot pull the images of $version from $registry"
  fi
  compose up --detach --wait --wait-timeout 600 postgres ||
    fail "PostgreSQL did not start: 'docker compose logs postgres', in $dir, says why"
  # The other containers created, not started: the restore needs their volumes (the SFTP gateway's).
  compose create || fail "cannot create the containers: 'docker compose config', in $dir, says why"
elif [ -n "$build" ]; then
  step "Building the images and starting the stack (the first build takes several minutes)"
  compose up --build --detach --wait --wait-timeout 900 ||
    fail "the stack did not start: 'docker compose logs', in $dir, says why"
else
  if [ -z "${pulled:-}" ]; then
    step "Pulling the images $image_tag of Libredi from $registry"
    compose pull --quiet ||
      fail "cannot pull the images $image_tag from $registry"
  fi
  step "Starting the stack"
  compose up --detach --wait --wait-timeout 600 ||
    fail "the stack did not start: 'docker compose logs', in $dir, says why"
fi

listen=$(env_get LIBREDI_PORT)
listen=${listen:-${port:-8080}}
base="http://127.0.0.1:$listen"
if [ -n "$recovery" ]; then
  if [ -z "$dry" ]; then write_marker awaiting-restore; fi
  cat <<EOF

Libredi ${version:-from $source_dir} is installed in $dir with the kept .env and configuration,
and waits for the restore: PostgreSQL runs, nothing else. Next (docs/disaster-recovery.md):
  - restore the backup with scripts/restore.sh, from $dir, with --advance-numbering;
  - then start the stack: docker compose up --wait, and point the DNS here last.
EOF
  [ -z "$dry" ] || echo "Dry run: nothing was changed."
  exit 0
fi
if [ -z "$dry" ]; then
  curl --fail --silent --show-error --max-time 10 "$base/api/healthz" >/dev/null ||
    fail "the stack started but the api does not answer on $base/api/healthz"
fi

# --- 6. The environments --------------------------------------------------------------------------

# Partners, endpoints and flows belong to an environment, and API tokens to `test` and
# `production`: the two exist from the start. Nothing is changed when they are there.
step "Creating the environments test and production"
if [ -n "$dry" ]; then
  echo "    would add them to the database, unless they are there"
else
  compose exec -T postgres psql --quiet --username=libredi --dbname=libredi --set ON_ERROR_STOP=1 \
    --command "INSERT INTO api.environments (key, name, is_production) VALUES
      ('test', 'Test', false), ('production', 'Production', true) ON CONFLICT (key) DO NOTHING" ||
    fail "cannot create the environments in the database: 'docker compose logs postgres' says why"
fi

# --- 7. The first admin token ---------------------------------------------------------------------

# The bootstrap token of .env creates a named admin token, which revokes it. The secret goes to a
# file only its owner reads; it is never printed.
token_file="$dir/first-admin-token"
step "Creating the first admin token"
bootstrap=$(env_get LIBREDI_ADMIN_TOKEN)
if [ -f "$token_file" ]; then
  echo "    already created: $token_file"
elif [ "$token_done" = kept ]; then
  echo "    skipped: the .env is an earlier installation's, whose tokens come back with its backup (docs/disaster-recovery.md)"
elif [ -n "$token_done" ]; then
  echo "    already created, and $token_file was removed: create other tokens in the console"
elif [ -z "$bootstrap" ] && { [ -z "$dry" ] || [ -f "$dir/.env" ]; }; then
  echo "    skipped: LIBREDI_ADMIN_TOKEN is empty in .env (scripts/new-admin-token.sh makes one)"
elif [ -n "$dry" ]; then
  echo "    would create an admin token (test and production, 90 days) into $token_file"
else
  (umask 077 && printf 'Authorization: Bearer %s\n' "$bootstrap" >"$work/authorization")
  status=$(
    umask 077
    curl --silent --show-error --max-time 15 --output "$work/token.json" \
      --write-out '%{http_code}' --header @"$work/authorization" \
      --header 'Content-Type: application/json' \
      --data '{"name":"first admin (install.sh)","role":"admin","environments":["test","production"]}' \
      "$base/api/tokens"
  ) || status=000
  secret=$(sed -n 's/.*"secret": *"\(libredi_[0-9a-f]\{16\}_[A-Za-z0-9_-]\{43\}\)".*/\1/p' \
    "$work/token.json" 2>/dev/null | head -n 1)
  if [ "$status" = 201 ] && [ -n "$secret" ]; then
    (umask 077 && printf '%s\n' "$secret" >"$token_file")
    token_done=created
    write_marker incomplete
    echo "    created, in $token_file (only you can read it)"
  elif [ "$status" = 201 ]; then
    # Created, so the bootstrap token is revoked: keep the answer, which holds the secret.
    mv "$work/token.json" "$dir/first-admin-token.json"
    token_done=created
    write_marker incomplete
    fail "the admin token was created, but its secret is not where expected: read $dir/first-admin-token.json"
  elif [ "$status" = 401 ] || [ "$status" = 403 ]; then
    echo "    skipped: the bootstrap token is used up or expired; run scripts/new-admin-token.sh," \
      "restart the api, and run this again" >&2
  else
    fail "the api answered $status to the creation of the admin token"
  fi
fi

# --- Done -----------------------------------------------------------------------------------------

upgraded_backup=$backup_done
previous=""
backup_done=""
if [ -z "$dry" ]; then
  write_marker complete
else
  echo
  echo "Dry run: nothing was changed."
  exit 0
fi

https=$(env_get LIBREDI_DOMAIN)
cat <<EOF

Libredi ${version:-from $source_dir} is running in $dir.
  - On this machine: $base (the console, /api, /mcp).
EOF
if [ -n "$https" ] && [ "$https" != localhost ]; then
  cat <<EOF
  - From elsewhere: https://$https once its DNS record points here and the ports 80 and 443 are
    open; the certificate comes at the first request (docker compose logs proxy-tls).
EOF
fi
cat <<EOF
Next:
  - sign in to the console with the token in $token_file, keep it in a password
    manager, then delete the file;
  - keep a copy of $dir/.env apart from this machine and from its backups: it holds the
    passwords of the database and the private sealing keys of the endpoints' secrets
    (LIBREDI_SEAL_PRIVATE_KEYS), without which those secrets cannot be opened;
  - back up with scripts/backup.sh (docs/backup.md); upgrade with --upgrade (docs/upgrades.md);
EOF
if [ -n "$upgraded_backup" ]; then
  cat <<EOF
  - the backup taken before the upgrade is in $dir/$upgraded_backup: keep it until the new version
    has run for a while (docs/upgrades.md says how to roll back with it);
EOF
fi
cat <<EOF
  - add a partner: docs/install.md, "First partner over SFTP"; before real traffic,
    docs/go-live-checklist.md and scripts/check-go-live.sh.
EOF
exit 0
}
