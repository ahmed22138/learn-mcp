import { auth } from "./auth.ts";

// The three pages a user sees while connecting Claude or ChatGPT:
// sign in (or create an account), choose a company, approve access.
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
<script>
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
