import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// When Claude or ChatGPT connects, its client_id is an HTTPS URL (a Client ID
// Metadata Document). Better Auth's CIMD plugin fetches that URL through this
// function, so this is the one place our server makes a request to an address
// someone else chose. That makes it a server-side request forgery (SSRF) risk.
//
// Better Auth asks the transport to resolve the host name once, refuse private
// addresses and pin the connection. A Worker can't do that: fetch() resolves
// DNS inside Cloudflare's network, and we never see the address. What makes
// that acceptable on a deployed Worker is that its requests leave from
// Cloudflare's edge, which has no route to your private networks. So here we
// do what a Worker can: allow only public HTTPS host names, refuse redirects
// and limit the time. Under `npm run dev` the Worker runs on your own computer,
// where a host name that resolves to a private address would still be
// reachable, so only connect clients you trust while developing.

const TIMEOUT_MS = 5_000;

/** Host names that point at this machine or a private network, never at a real client. */
function isBlockedHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
	// IP literals: a real client publishes its document under a domain name.
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
	if (host.startsWith("[") || host.includes(":")) return true;
	// A name with no dot (such as "intranet") is never a public host.
	return !host.includes(".");
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));

	if (url.protocol !== "https:") {
		throw new Error("Client metadata must be served over HTTPS.");
	}
	if (url.username || url.password) {
		throw new Error("Client metadata URLs can't contain credentials.");
	}
	if (isBlockedHost(url.hostname)) {
		throw new Error("Client metadata must be on a public host name.");
	}

	// Keep the plugin's own abort signal, and add our time limit to it.
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

	// redirect: "manual" hands a 301, 302, 303, 307 or 308 back to the plugin,
	// which refuses it, instead of following it to an address we never checked.
	// A 304 Not Modified isn't a redirect, so the plugin's cache revalidation
	// (If-None-Match) still works.
	const request = input instanceof Request ? input : url;
	return fetch(request, { ...init, redirect: "manual", signal });
};
