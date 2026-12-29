import { env } from "cloudflare:workers";
import { auth } from "./auth.ts";

// The three pages a user sees while connecting Claude or ChatGPT:
// sign in (or create an account), choose a company, approve access; and the
// page where someone invited by invite_member accepts.
//
// Better Auth sends the user to each page with a signed query string. Each
// page passes that string back, unchanged, as `oauth_query` when it posts, so
// Better Auth knows which authorization request the user is finishing and can
// tell if anyone changed it. Pages are plain HTML with a little script, so a
// learner can read every line.

const html = (title: string, body: string, status = 200) =>
	new Response(
		`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Stockroom</title>
<style>
	body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
	h1 { font-size: 1.4rem; }
	label { display: block; margin: .75rem 0 .25rem; }
	input, select { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; }
	button { margin-top: 1rem; padding: .5rem 1rem; font: inherit; cursor: pointer; }
	.muted { color: #59636e; font-size: .9rem; }
	.error { color: #b42318; min-height: 1.5em; }
	@media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } .muted { color: #9198a1; } }
</style>
</head>
<body>
${body}
<p class="error" id="error" role="alert"></p>
<script>
// Posts JSON to Better Auth with the signed query, then follows its redirect.
async function post(path, body) {
	const oauth_query = location.search.slice(1);
	const response = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ...body, oauth_query }),
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) {
		document.getElementById("error").textContent = data.message || data.error_description || "Something went wrong. Try again.";
		return;
	}
	if (data.url) location.href = data.url;
}
</script>
</body>
</html>`,
		{
			status,
			headers: {
				"content-type": "text/html; charset=utf-8",
				// These pages ask for a password: never cache them, and never
				// let another site show them in a frame.
				"cache-control": "no-store",
				"x-frame-options": "DENY",
				"content-security-policy": "frame-ancestors 'none'",
			},
		},
	);

/** Escapes text before it goes into the HTML. Company and client names come from users. */
function escape(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function signInPage(): Response {
	return html(
		"Sign in",
		`<h1>Sign in to Stockroom</h1>
<p class="muted">An app is asking to connect to your Stockroom sales data.</p>
<form id="sign-in">
	<label for="email">Email</label>
	<input id="email" name="email" type="email" autocomplete="email" required>
	<label for="password">Password</label>
	<input id="password" name="password" type="password" autocomplete="current-password" required minlength="10">
	<button type="submit">Sign in</button>
</form>
<details>
	<summary>New here? Create an account</summary>
	<form id="sign-up">
		<label for="name">Your name</label>
		<input id="name" name="name" autocomplete="name" required maxlength="80">
		<label for="new-email">Email</label>
		<input id="new-email" name="email" type="email" autocomplete="email" required>
		<label for="new-password">Password (at least 10 characters)</label>
		<input id="new-password" name="password" type="password" autocomplete="new-password" required minlength="10">
		<button type="submit">Create account</button>
	</form>
</details>
<details>
	<summary>Sign in with your company (SSO)</summary>
	<form id="sso">
		<label for="work-email">Work email</label>
		<input id="work-email" name="email" type="email" autocomplete="email" required>
		<button type="submit">Continue with my company</button>
		<p class="muted">For companies that have set up single sign-on with Stockroom.</p>
	</form>
</details>
<script>
// Better Auth finds the company's identity provider from the email's domain
// and sends the browser there. The signed oauth_query that post() adds is
// kept through the round trip, so the app's connection carries on afterwards.
document.getElementById("sso").addEventListener("submit", (event) => {
	event.preventDefault();
	const form = new FormData(event.target);
	post("/api/auth/sign-in/sso", { email: form.get("email"), callbackURL: "/sign-in" });
});
document.getElementById("sign-in").addEventListener("submit", (event) => {
	event.preventDefault();
	const form = new FormData(event.target);
	post("/api/auth/sign-in/email", { email: form.get("email"), password: form.get("password") });
});
document.getElementById("sign-up").addEventListener("submit", (event) => {
	event.preventDefault();
	const form = new FormData(event.target);
	post("/api/auth/sign-up/email", { name: form.get("name"), email: form.get("email"), password: form.get("password") });
});
</script>`,
	);
}

export async function selectCompanyPage(request: Request): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return html("Signed out", "<h1>Your session has ended</h1><p>Start connecting again from your app.</p>", 401);

	const companies = await auth.api.listOrganizations({ headers: request.headers });
	const options = companies
		.map((company) => `<option value="${escape(company.id)}">${escape(company.name)}</option>`)
		.join("");

	return html(
		"Choose a company",
		`<h1>Choose a company</h1>
<p class="muted">Signed in as ${escape(session.user.email)}. The app will only see this company's sales data.</p>
<form id="choose">
	<label for="company">Company</label>
	<select id="company" name="company" required>${options}</select>
	<button type="submit">Continue</button>
</form>
<script>
document.getElementById("choose").addEventListener("submit", async (event) => {
	event.preventDefault();
	const organizationId = new FormData(event.target).get("company");
	// Remember the choice on the session, then let Better Auth check it and continue.
	const response = await fetch("/api/auth/organization/set-active", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ organizationId }),
	});
	if (!response.ok) {
		document.getElementById("error").textContent = "That company couldn't be chosen. Try again.";
		return;
	}
	post("/api/auth/oauth2/continue", { postLogin: true });
});
</script>`,
	);
}

export async function consentPage(request: Request): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return html("Signed out", "<h1>Your session has ended</h1><p>Start connecting again from your app.</p>", 401);

	const query = new URL(request.url).searchParams;
	const clientId = query.get("client_id") ?? "";
	const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);

	// Show the client's own name where we know it. For a CIMD client the ID is
	// its URL (such as https://chatgpt.com/oauth/client.json), so show the
	// host as well: a name is chosen by the client, the host isn't.
	let clientName = clientId;
	try {
		const client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers });
		if (client.client_name) clientName = client.client_name;
	} catch {
		// Fall back to the client ID.
	}
	let clientHost = "";
	try {
		clientHost = new URL(clientId).host;
	} catch {
		// A registered client's ID isn't a URL.
	}

	const orgId = (session.session as Record<string, unknown>).activeOrganizationId;
	const company =
		typeof orgId === "string"
			? await auth.api.getFullOrganization({ query: { organizationId: orgId }, headers: request.headers }).catch(() => null)
			: null;

	return html(
		"Allow access",
		`<h1>Allow ${escape(clientName)}?</h1>
${clientHost ? `<p class="muted">From ${escape(clientHost)}</p>` : ""}
<p>It will be able to read your sales data in <strong>${escape(company?.name ?? "your company")}</strong>, as ${escape(session.user.email)}.</p>
<p class="muted">Requested access: ${scopes.map(escape).join(", ") || "none"}</p>
<button id="allow">Allow</button>
<button id="deny">Deny</button>
<script>
document.getElementById("allow").addEventListener("click", () => post("/api/auth/oauth2/consent", { accept: true }));
document.getElementById("deny").addEventListener("click", () => post("/api/auth/oauth2/consent", { accept: false }));
</script>`,
	);
}

/** An invitation as the accept page needs it, read from D1. */
interface InvitationView {
	email: string;
	role: string | null;
	status: string;
	expiresAt: string | number;
	companyName: string;
}

/**
 * Where an invitee accepts an invitation from invite_member. Stockroom sends
 * no email, so the admin passes the link on; the link alone proves nothing.
 * Better Auth's own accept endpoint does the real checks when the button is
 * pressed: the invitation is pending and unexpired, the signed-in user's
 * email matches it, and that email is verified
 * (requireEmailVerificationOnInvitation in auth-plugins.ts). This page only
 * explains the outcome in advance, and shows the company's name only to the
 * address the invitation is for.
 */
export async function acceptInvitationPage(request: Request): Promise<Response> {
	const id = new URL(request.url).searchParams.get("id") ?? "";
	const gone = () => html("Invitation", "<h1>This invitation isn't valid</h1><p>It may have expired, been used or been cancelled. Ask the company's admin for a new one.</p>", 404);
	if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return gone();

	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		// Sign in (or create an account) here, then come back to this page.
		return html(
			"Accept an invitation",
			`<h1>Accept an invitation</h1>
<p class="muted">Sign in with the email address the invitation was sent to.</p>
<form id="sign-in">
	<label for="email">Email</label>
	<input id="email" name="email" type="email" autocomplete="email" required>
	<label for="password">Password</label>
	<input id="password" name="password" type="password" autocomplete="current-password" required minlength="10">
	<button type="submit">Sign in</button>
</form>
<details>
	<summary>New here? Create an account</summary>
	<form id="sign-up">
		<label for="name">Your name</label>
		<input id="name" name="name" autocomplete="name" required maxlength="80">
		<label for="new-email">Email</label>
		<input id="new-email" name="email" type="email" autocomplete="email" required>
		<label for="new-password">Password (at least 10 characters)</label>
		<input id="new-password" name="password" type="password" autocomplete="new-password" required minlength="10">
		<button type="submit">Create account</button>
	</form>
</details>
<script>
// Not post(): there is no OAuth request to continue here, only this page to reload.
async function send(path, body) {
	const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	if (response.ok) return location.reload();
	const data = await response.json().catch(() => ({}));
	document.getElementById("error").textContent = data.message || "That didn't work. Try again.";
}
document.getElementById("sign-in").addEventListener("submit", (event) => {
	event.preventDefault();
	const form = new FormData(event.target);
	send("/api/auth/sign-in/email", { email: form.get("email"), password: form.get("password") });
});
document.getElementById("sign-up").addEventListener("submit", (event) => {
	event.preventDefault();
	const form = new FormData(event.target);
	send("/api/auth/sign-up/email", { name: form.get("name"), email: form.get("email"), password: form.get("password") });
});
</script>`,
		);
	}

	const invitation = await env.AUTH_DB.prepare(
		`SELECT i."email", i."role", i."status", i."expiresAt", o."name" AS "companyName"
		FROM "invitation" i JOIN "organization" o ON o."id" = i."organizationId"
		WHERE i."id" = ? LIMIT 1`,
	)
		.bind(id)
		.first<InvitationView>();
	if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt) < new Date()) return gone();

	const signedInAs = `<p class="muted">Signed in as ${escape(session.user.email)}.</p>`;
	const signOut = `<button id="sign-out">Sign out</button>
<script>
document.getElementById("sign-out").addEventListener("click", async () => {
	await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
	location.reload();
});
</script>`;

	if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
		// Not the invitee: say nothing about which company invited whom.
		return html("Accept an invitation", `<h1>This invitation is for another email address</h1>${signedInAs}<p>Sign out, then sign in with the address the invitation was sent to.</p>${signOut}`, 403);
	}
	if (!session.user.emailVerified) {
		return html(
			"Accept an invitation",
			`<h1>Your email address isn't verified yet</h1>${signedInAs}
<p>Stockroom can only add you to <strong>${escape(invitation.companyName)}</strong> once it knows this address is yours, and it doesn't send verification email yet. Ask the company's admin to contact Stockroom support.</p>${signOut}`,
			403,
		);
	}

	return html(
		"Accept an invitation",
		`<h1>Join ${escape(invitation.companyName)}?</h1>${signedInAs}
<p>You were invited as <strong>${escape(invitation.role ?? "member")}</strong>.</p>
<button id="accept">Accept</button>
<p id="done"></p>
<script>
document.getElementById("accept").addEventListener("click", async () => {
	const response = await fetch("/api/auth/organization/accept-invitation", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ invitationId: ${JSON.stringify(id)} }),
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) {
		document.getElementById("error").textContent = data.message || "The invitation couldn't be accepted.";
		return;
	}
	document.getElementById("accept").remove();
	document.getElementById("done").textContent =
		"You're in. To use this company in Claude or ChatGPT, connect (or reconnect) the Stockroom app and choose it when you sign in.";
});
</script>`,
	);
}

/**
 * Where a company's owner or admin links the company's own identity provider
 * (OIDC) to its organization. Better Auth's /sso/register does the real
 * checks: the signed-in user must be an owner or admin of the company they
 * choose (and auth.ts refuses a provider with no company). The client secret
 * is typed here, in the company admin's browser, and goes straight to the
 * server: never into a chat or a tool.
 *
 * A provider signs nobody in until the company proves it owns the email
 * domain with a DNS TXT record (domainVerification in auth-plugins.ts).
 */
export async function companySsoPage(request: Request): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		return html("Company sign-in", "<h1>Sign in first</h1><p>Open <a href=\"/sign-in\">the sign-in page</a>, then come back to this page.</p>", 401);
	}

	// Only companies where this user may register a provider.
	const { results: companies } = await env.AUTH_DB.prepare(
		`SELECT o."id", o."name" FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
		WHERE m."userId" = ? AND (m."role" LIKE '%owner%' OR m."role" LIKE '%admin%') ORDER BY o."name"`,
	)
		.bind(session.user.id)
		.all<{ id: string; name: string }>();
	if (companies.length === 0) {
		return html("Company sign-in", `<h1>Only owners and admins can set this up</h1><p class="muted">Signed in as ${escape(session.user.email)}.</p>`, 403);
	}
	const ids = companies.map((c) => c.id);
	const { results: providers } = await env.AUTH_DB.prepare(
		`SELECT p."providerId", p."domain", p."domainVerified", o."name" AS "company"
		FROM "ssoProvider" p JOIN "organization" o ON o."id" = p."organizationId"
		WHERE p."organizationId" IN (${ids.map(() => "?").join(", ")}) ORDER BY o."name", p."providerId"`,
	)
		.bind(...ids)
		.all<{ providerId: string; domain: string; domainVerified: number | null; company: string }>();

	const origin = new URL(request.url).origin;
	const existing = providers
		.map(
			(p) => `<li><strong>${escape(p.providerId)}</strong> for ${escape(p.company)} (${escape(p.domain)}):
	${p.domainVerified ? "domain verified, staff can sign in" : `<em>domain not verified yet</em> <button data-verify="${escape(p.providerId)}">Check DNS now</button>`}</li>`,
		)
		.join("");

	return html(
		"Company sign-in",
		`<h1>Sign in with your company</h1>
<p class="muted">Signed in as ${escape(session.user.email)}. Staff who sign in through your identity provider join your company as <strong>members</strong> the first time; an admin can promote them.</p>
${existing ? `<h2>Your identity providers</h2><ul>${existing}</ul>` : ""}
<h2>Add an OIDC identity provider</h2>
<form id="register">
	<label for="company">Company</label>
	<select id="company" name="company" required>${companies.map((c) => `<option value="${escape(c.id)}">${escape(c.name)}</option>`).join("")}</select>
	<label for="providerId">Short name (lowercase letters, digits and dashes)</label>
	<input id="providerId" name="providerId" required pattern="[a-z0-9-]{3,40}" placeholder="bigretail-okta">
	<label for="issuer">Issuer URL</label>
	<input id="issuer" name="issuer" type="url" required placeholder="https://bigretail.okta.com/oauth2/default">
	<label for="domain">Staff email domain</label>
	<input id="domain" name="domain" required pattern="[a-z0-9.-]+\\.[a-z]{2,}" placeholder="bigretail.example">
	<label for="clientId">Client ID</label>
	<input id="clientId" name="clientId" required autocomplete="off">
	<label for="clientSecret">Client secret</label>
	<input id="clientSecret" name="clientSecret" type="password" required autocomplete="off">
	<p class="muted">In your identity provider, set the sign-in redirect URI to
	<code>${escape(origin)}/api/auth/sso/callback/&lt;short name&gt;</code>.</p>
	<button type="submit">Add provider</button>
</form>
<p id="next"></p>
<script>
document.getElementById("register").addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = new FormData(event.target);
	const providerId = form.get("providerId");
	const domain = form.get("domain");
	const response = await fetch("/api/auth/sso/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			organizationId: form.get("company"),
			providerId,
			issuer: form.get("issuer"),
			domain,
			oidcConfig: { clientId: form.get("clientId"), clientSecret: form.get("clientSecret"), pkce: true, mapping: {} },
		}),
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) {
		document.getElementById("error").textContent = data.message || "The provider couldn't be added.";
		return;
	}
	event.target.reset();
	document.getElementById("next").textContent =
		"Added. Now prove you own " + domain + ": add a DNS TXT record named _better-auth-token-" + providerId + "." + domain +
		" with the value " + (data.domainVerificationToken || "(see your provider list)") + ", then reload this page and press Check DNS now.";
});
for (const button of document.querySelectorAll("[data-verify]")) {
	button.addEventListener("click", async () => {
		const response = await fetch("/api/auth/sso/verify-domain", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ providerId: button.dataset.verify }),
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			document.getElementById("error").textContent = data.message || "The TXT record wasn't found yet. DNS can take a while; try again later.";
			return;
		}
		location.reload();
	});
}
</script>`,
	);
}
