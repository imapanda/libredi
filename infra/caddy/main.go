// Command caddy is the reverse proxy of the stack: Caddy with the modules of its standard
// distribution and a rate limit, built here from its sources so that a fixed version of a library
// that Caddy compiles in (golang.org/x/net, for example) can be taken before Caddy releases one.
// The versions are in go.mod; Dependabot proposes the new ones, and scripts/scan-image.sh checks
// the image.
package main

import (
	caddycmd "github.com/caddyserver/caddy/v2/cmd"

	// The modules of the standard distribution.
	_ "github.com/caddyserver/caddy/v2/modules/standard"

	// The rate_limit handler (#396), by Caddy's author: requests per client address. Not in the
	// standard distribution; listed on caddyserver.com.
	_ "github.com/mholt/caddy-ratelimit"
)

func main() {
	caddycmd.Main()
}
