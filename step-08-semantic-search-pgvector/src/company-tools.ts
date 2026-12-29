import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { findMemberByEmail, inviteMember, listMyCompanies, removeMember, strongestRole } from "./company.ts";
import { getSettings, settingsSchema, updateSettings } from "./settings.ts";
import { isAdmin, type TenantContext } from "./tenant.ts";
import { toolError, withAdvice } from "./tool-results.ts";

// The company tools (instruction 5). Like every tool, they act only on the
// company in the tenant context, and none takes a company or user ID: a
// person is named by their email address, and only within this company.
//
// The admin-only tools check the role read from the database on this very
// request (tenant.ts), so a demoted admin is refused on their next call.

/** The 403-style refusal every admin-only tool gives a member. Written for the model: what happened, then what to do. */
export const forbidden = (tool: string, tenant: TenantContext) =>
	toolError(
		`Forbidden (403): ${tool} is only for company owners and admins, and your role in this company is ${tenant.role}. Don't retry. Tell the user to ask an owner or admin of their company.`,
	);

const email = z.string().trim().toLowerCase().email().max(254);

export function registerCompanyTools(server: McpServer, tenant: TenantContext): void {
	server.registerTool(
		"list_my_companies",
		{
			title: "List my companies",
			description:
				"List every company the signed-in user belongs to, with their role in each, and which one this connection is for. Use it when the user asks which companies they can work in, or wants to work in another company. This connection always works in one company, chosen when the app was connected, and no tool can change it: to work in another company, the user reconnects the app (disconnect it, connect again, and choose that company on the sign-in page).",
			inputSchema: z.object({}).strict(),
			outputSchema: z.object({
				companies: z.array(
					z.object({
						companyId: z.string(),
						name: z.string(),
						role: z.string().describe("owner, admin or member."),
						current: z.boolean().describe("True for the company this connection is for."),
					}),
				),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		() =>
			withAdvice("list_my_companies", tenant, "Your companies couldn't be listed. Try once more.", async () => {
				const companies = await listMyCompanies(tenant);
				const lines = companies.map((c) => `- ${c.name}: ${c.role}${c.current ? " (this connection)" : ""}`);
				lines.push("To work in another company, reconnect the app and choose it when signing in. No tool can switch companies.");
				return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { companies } };
			}),
	);

	server.registerTool(
		"get_company_settings",
		{
			title: "Show company settings",
			description:
				"Show the company's settings: its reporting currency, the month its fiscal year starts, and its monthly sales target. Any member can read them. Use it before answering anything that depends on them, such as \"this fiscal year\". The currency is a label: sales figures from other tools are still in Pakistani rupees.",
			inputSchema: z.object({}).strict(),
			outputSchema: settingsSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		() =>
			withAdvice("get_company_settings", tenant, "The company's settings couldn't be read. Try once more.", async () => {
				const { settings } = await getSettings(tenant);
				return {
					content: [
						{
							type: "text",
							text: `Currency ${settings.currency}; fiscal year starts in month ${settings.fiscalYearStartMonth}; monthly sales target ${settings.salesThreshold ?? "not set"}.`,
						},
					],
					structuredContent: settings,
				};
			}),
	);

	server.registerTool(
		"update_company_settings",
		{
			title: "Change company settings",
			description:
				"Change one or more of the company's settings: currency, fiscalYearStartMonth (1 to 12) or salesThreshold (a monthly target, or null to clear it). Settings you leave out keep their values. Admin-only: members get a permission error. Read the change back to the user and get their yes before calling. Other locations may show the old values for up to a minute.",
			inputSchema: settingsSchema
				.partial()
				.strict()
				.refine((change) => Object.keys(change).length > 0, "Give at least one setting to change."),
			outputSchema: settingsSchema,
			// It overwrites values but changes nothing else, and calling it again with the same values changes nothing.
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		(change) => {
			if (!isAdmin(tenant)) return forbidden("update_company_settings", tenant);
			return withAdvice("update_company_settings", tenant, "The settings weren't changed. Try once more.", async () => {
				const settings = await updateSettings(tenant, change);
				return {
					content: [
						{
							type: "text",
							text: `Saved. Currency ${settings.currency}; fiscal year starts in month ${settings.fiscalYearStartMonth}; monthly sales target ${settings.salesThreshold ?? "not set"}.`,
						},
					],
					structuredContent: settings,
				};
			});
		},
	);

	server.registerTool(
		"invite_member",
		{
			title: "Invite a member",
			description:
				"Invite someone into this company by email address, as a member (read-only) or an admin. Admin-only: members get a permission error. Stockroom sends no email: the result has a link that the user must send the invitee themselves. The invitee opens it, signs in with that same email address (which must be verified) and accepts, within 48 hours. Inviting the same address again renews the invitation instead of making a second one.",
			inputSchema: z
				.object({
					email: email.describe("The invitee's email address. They must sign in with exactly this address."),
					role: z.enum(["member", "admin"]).default("member").describe("member (read-only, the default) or admin."),
				})
				.strict(),
			outputSchema: z.object({
				invitationId: z.string(),
				email: z.string(),
				role: z.enum(["member", "admin"]),
				expiresAt: z.string().describe("When the link stops working, in UTC (ISO 8601)."),
				acceptUrl: z.string().describe("The link to send the invitee."),
			}),
			// It renews rather than duplicates, so calling it twice is harmless.
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		({ email: address, role }) => {
			if (!isAdmin(tenant)) return forbidden("invite_member", tenant);
			return withAdvice("invite_member", tenant, "The invitation couldn't be made. Try once more.", async () => {
				if (await findMemberByEmail(tenant, address)) {
					return toolError(`${address} is already a member of this company, so no invitation was made. Use list_company_members to see their role.`);
				}
				const invitation = await inviteMember(tenant, address, role);
				return {
					content: [
						{
							type: "text",
							text: `Invited ${invitation.email} as ${invitation.role}. Stockroom sends no email: give them this link yourself: ${invitation.acceptUrl} . They must sign in as ${invitation.email}, with a verified address, before ${invitation.expiresAt}.`,
						},
					],
					structuredContent: invitation,
				};
			});
		},
	);

	server.registerTool(
		"remove_member",
		{
			title: "Remove a member",
			description:
				"Remove a person from this company, by their email address. They lose access on their very next call, and any app they connected for this company must be reconnected by someone who is still a member. Admin-only: members get a permission error. Owners can't be removed, only an owner can remove an admin, and you can't remove yourself. Confirm the exact person with the user before calling: this can't be undone except by inviting them again.",
			inputSchema: z.object({ email: email.describe("The email address of the member to remove, as list_company_members shows it.") }).strict(),
			outputSchema: z.object({ removed: z.string(), role: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		({ email: address }) => {
			if (!isAdmin(tenant)) return forbidden("remove_member", tenant);
			return withAdvice("remove_member", tenant, "The member couldn't be removed. Try once more.", async () => {
				const member = await findMemberByEmail(tenant, address);
				// The same answer whether the address belongs to nobody or to someone in another company.
				if (!member) {
					return toolError(`No member of this company has the email ${address}. Check the address with list_company_members.`);
				}
				const role = strongestRole(member.role);
				if (member.userId === tenant.userId) {
					return toolError("You can't remove yourself. Ask another owner or admin of the company to do it.");
				}
				if (role === "owner") {
					return toolError(`Forbidden (403): ${address} is an owner of this company, and owners can't be removed with this tool. Don't retry.`);
				}
				if (role === "admin" && tenant.role !== "owner") {
					return toolError(`Forbidden (403): ${address} is an admin, and only an owner can remove an admin. Your role is ${tenant.role}. Don't retry.`);
				}
				await removeMember(tenant, member);
				return {
					content: [{ type: "text", text: `Removed ${member.email} (${role}) from this company. They lose access on their next call.` }],
					structuredContent: { removed: member.email, role },
				};
			});
		},
	);
}
