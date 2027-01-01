/** An address this machine answers itself: what is sent to it crosses no network. */
function isLocal(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Checks the address of the api given to a command, which sends it the token of
 * LIBREDI_API_TOKEN: over https, or over http to this machine only, as the proxy of an installation
 * listens. Another http address takes `--allow-http`, for a private network that someone vouches for.
 * Throws with what to change, never with the address, which can hold a password.
 */
export function checkApiAddress(api: string, allowHttp: boolean): void {
  if (!URL.canParse(api)) throw new Error("--api must be an http or https URL");
  const { protocol, hostname, username, password } = new URL(api);
  if (protocol !== "https:" && protocol !== "http:") {
    throw new Error("--api must be an http or https URL");
  }
  if (username !== "" || password !== "") {
    throw new Error("--api must not hold a user or a password: the token is LIBREDI_API_TOKEN");
  }
  if (protocol === "http:" && !isLocal(hostname) && !allowHttp) {
    throw new Error(
      "--api must be https: over http, anyone on the way reads the token. On a private network that you trust, add --allow-http",
    );
  }
}
