import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isAdmin, ROLES, type TenantContext, TIERS } from "./tenant.ts";
import { listCompanyMembers, memberSchema } from "./members.ts";
import { toolError, withAdvice } from "./tool-results.ts";

// The model reads the names, descriptions and schemas below to decide which
// tool to call and what to send, so they are written for the model.

/**
 * Registers the tools for one caller. `caller` is the verified user, company
 * and current role for this request (see tenant.ts); handlers read it from
 * here, never from their arguments.
 */
export function registerTools(server: McpServer, caller: TenantContext): void {
	server.registerTool(
		"get_my_access",
		{
			title: "Show my access",
			description:
				"Show who the user is signed in as in this app: their user ID, the company this connection is for, and their role there (owner, admin or member). Use this when the user asks who they are signed in as, which company they are working in, or what they are allowed to do. The company is the one chosen when the app was connected; to change it, the user reconnects the app.",
			inputSchema: z.object({}).strict(),
			outputSchema: z.object({
				userId: z.string(),
				companyId: z.string().describe("The company this connection is for."),
				role: z.enum(ROLES).describe("The user's role in that company right now."),
				isAdmin: z.boolean().describe("True for owners and admins, who can use admin-only tools."),
				tier: z.enum(TIERS).describe("Where the company's data is kept: the shared database, or its own dedicated one."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		() => ({
			content: [
				{
					type: "text",
					text: `Signed in as user ${caller.userId}, in company ${caller.orgId} (${caller.tier} tier), with the role ${caller.role}.`,
				},
			],
			structuredContent: {
				userId: caller.userId,
				companyId: caller.orgId,
				role: caller.role,
				isAdmin: isAdmin(caller),
				tier: caller.tier,
			},
		}),
	);

	server.registerTool(
		"list_company_members",
		{
			title: "List company members",
			description:
				"List the people in the company this connection is for, with each person's name, email and role (owner, admin or member). Admin-only: it works for owners and admins, and returns a permission error for members. Use it when an admin asks who is in their company or what role someone has. It can't add, remove or change members.",
			inputSchema: z.object({
				limit: z
					.number()
					.int()
					.min(1)
					.max(100)
					.default(50)
					.describe("How many members to return, from 1 to 100, oldest first. Defaults to 50."),
			}).strict(),
			outputSchema: z.object({
				members: z.array(memberSchema),
				total: z.number().int().describe("How many members the company has in all."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		({ limit }) => {
			// Checked on every call against the role read from the database for
			// this request, so a demoted admin loses access straight away.
			if (!isAdmin(caller)) {
				return toolError(
					`Forbidden (403): list_company_members is only for company owners and admins, and your role in this company is ${caller.role}. Don't retry. Tell the user to ask an owner or admin of their company.`,
				);
			}
			return withAdvice(
				"list_company_members",
				caller,
				"The company's members couldn't be listed. Try once more. If it still fails, tell the user the member list can't be reached right now.",
				async () => {
					const result = await listCompanyMembers(caller.orgId, limit);
					const lines = result.members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
					if (result.total > result.members.length) {
						lines.push(`Showing ${result.members.length} of ${result.total} members. Ask for a higher limit to see more.`);
					}
					return {
						content: [{ type: "text", text: lines.join("\n") || "This company has no members." }],
						structuredContent: result,
					};
				},
			);
		},
	);
}
