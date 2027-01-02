#!/bin/sh
# The overload drill: an api given ten times what it can take, on a real PostgreSQL (the image of
# infra/postgres, in a container of its own on a free port, removed with its data afterwards). Fails
# if a file is lost or recorded twice, if one that was refused was recorded, if the console or the
# probe is refused, or if the api takes more memory than its container has. See docs/operations.md,
# "When more comes than a replica can handle", and e2e/overload-drill.mts.
#
#   scripts/overload-drill.sh            (LIBREDI_DRILL_SECONDS=5 LIBREDI_DRILL_ROUNDS=3 by default)
set -eu

# The database and its container are those of the restart drill.
exec "$(dirname "$0")/restart-drill.sh" overload
