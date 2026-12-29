import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db.ts";
import { type TenantContext, tenantKey } from "./tenant.ts";

// Each company's settings (book lesson 19.11): stored in Neon, in the
// company's own tenant database, under row-level security (migration 0008),
// and cached in Workers KV under org:<orgId>:settings.
//
// Neon is the source of truth. KV is only a cache: an entry lives for a few
// minutes, and update_company_settings deletes it after every change. KV is
// eventually consistent, so another Cloudflare location may still serve the
// old values for up to about a minute after an update (TENANCY.md). That is
// fine for display settings; a setting that must never be stale would be read
// from Neon instead.

export const CURRENCIES = ["PKR", "USD", "AED", "SAR", "GBP", "EUR"] as const;

export const settingsSchema = z.object({
	currency: z.enum(CURRENCIES).describe("The currency the company reports in (ISO 4217). A label only: no figure is converted."),
	fiscalYearStartMonth: z.number().int().min(1).max(12).describe("The month the fiscal year starts, 1 to 12. 7 is July."),
	salesThreshold: z
		.number()
		.min(0)
		.nullable()
		.describe("A monthly sales target in the company's currency, or null for none."),
});

export type CompanySettings = z.infer<typeof settingsSchema>;

/** What a company has until an admin changes anything: Pakistani rupees, a July fiscal year, no target. */
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: null };

/** How long a cached copy lives, in seconds. KV's minimum is 60. */
const CACHE_TTL_SECONDS = 300;

const cacheKey = (tenant: TenantContext) => tenantKey(tenant, "settings");

interface SettingsRow {
	currency: CompanySettings["currency"];
	fiscal_year_start_month: number;
	sales_threshold: string | null;
}

const fromRow = (row: SettingsRow | undefined): CompanySettings =>
	row
		? {
				currency: row.currency,
				fiscalYearStartMonth: row.fiscal_year_start_month,
				// numeric comes back from pg as text, so it can't lose precision.
				salesThreshold: row.sales_threshold === null ? null : Number(row.sales_threshold),
			}
		: DEFAULT_SETTINGS;

/** Reads the company's settings from Neon, ignoring the cache. */
async function readFromDatabase(tenant: TenantContext): Promise<CompanySettings> {
	const rows = await forTenant(tenant, (db) =>
		db.query<SettingsRow>(
			"SELECT currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold FROM company_settings WHERE org_id = $1",
		),
	);
	return fromRow(rows[0]);
}

/** The company's settings: from the KV cache when it has them, otherwise from Neon (and then cached). */
export async function getSettings(tenant: TenantContext): Promise<{ settings: CompanySettings; fromCache: boolean }> {
	const key = cacheKey(tenant);
	const cached = settingsSchema.safeParse(await env.SETTINGS_CACHE.get(key, "json"));
	// A damaged or out-of-date entry is treated as a miss, never trusted.
	if (cached.success) return { settings: cached.data, fromCache: true };

	const settings = await readFromDatabase(tenant);
	await env.SETTINGS_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
	return { settings, fromCache: false };
}

export const settingsUpdateSchema = settingsSchema.partial();
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>;

/**
 * Changes some of the company's settings and returns all of them. The caller
 * must already have checked that the user is an admin. Writes Neon first,
 * then deletes the cached copy, so the next read anywhere gets the new values
 * from Neon (after KV's own propagation delay elsewhere).
 */
export async function updateSettings(tenant: TenantContext, change: SettingsUpdate): Promise<CompanySettings> {
	const settings = await forTenant(
		tenant,
		async (db) => {
			const current = fromRow(
				(
					await db.query<SettingsRow>(
						"SELECT currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold FROM company_settings WHERE org_id = $1 FOR UPDATE",
					)
				)[0],
			);
			const next: CompanySettings = { ...current, ...change };
			await db.query(
				`INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
				 VALUES ($1, $2, $3, $4, $5)
				 ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency,
				   fiscal_year_start_month = EXCLUDED.fiscal_year_start_month, sales_threshold = EXCLUDED.sales_threshold,
				   updated_by = EXCLUDED.updated_by, updated_at = now()`,
				[next.currency, next.fiscalYearStartMonth, next.salesThreshold, tenant.userId],
			);
			return next;
		},
		"write",
	);
	await env.SETTINGS_CACHE.delete(cacheKey(tenant));
	return settings;
}
