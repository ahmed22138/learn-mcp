import { describe, expect, it } from "vitest";
import { envelopeFor, type TenantContext, tenantKey, tenantObjectName } from "../src/tenant.ts";

// Unit tests for the tenant-scoped names every later step builds on. If two
// companies could ever get the same key or object name, they would share
// data without any query being wrong.

const companyA: TenantContext = Object.freeze({
	orgId: "company_a",
	userId: "user_1",
	role: "member",
	tier: "shared",
	database: "HYPERDRIVE",
	requestId: "req-1",
	clientId: "client-1",
	scopes: ["sales"],
});
const companyB: TenantContext = { ...companyA, orgId: "company_b" };

describe("tenantKey", () => {
	it("puts the company first", () => {
		expect(tenantKey(companyA, "settings")).toBe("org:company_a:settings");
		expect(tenantKey(companyA, "limits", "daily")).toBe("org:company_a:limits:daily");
	});

	it("never gives two companies the same key", () => {
		expect(tenantKey(companyA, "settings")).not.toBe(tenantKey(companyB, "settings"));
	});

	it("refuses a part that could pose as another company's prefix", () => {
		// Without this check, "x" + ":org:company_b:settings" would read like company B's key.
		expect(() => tenantKey(companyA, "x:org:company_b")).toThrow(/can't be empty or contain ":"/);
		expect(() => tenantKey(companyA, "")).toThrow(/can't be empty/);
	});

	it("needs at least one part, so the bare company prefix is never a key", () => {
		expect(() => tenantKey(companyA)).toThrow(/at least one part/);
	});

	it("refuses a company ID the database would never accept", () => {
		expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/valid company ID/);
		expect(() => tenantKey({ orgId: "a:b" }, "settings")).toThrow(/valid company ID/);
	});
});

describe("tenantObjectName", () => {
	it("names one person's object inside their company", () => {
		expect(tenantObjectName(companyA)).toBe("org:company_a:user:user_1");
	});

	it("names a company-wide object by the company alone", () => {
		expect(tenantObjectName(companyA, "company")).toBe("org:company_a");
	});

	it("gives the same user in two companies two different objects", () => {
		expect(tenantObjectName(companyA)).not.toBe(tenantObjectName(companyB));
	});

	it("refuses IDs with characters that could change the name's meaning", () => {
		expect(() => tenantObjectName({ orgId: "company_a", userId: "u:1" })).toThrow(/valid user ID/);
		expect(() => tenantObjectName({ orgId: "a b", userId: "user_1" })).toThrow(/valid company ID/);
	});
});

describe("envelopeFor", () => {
	it("carries the company, user and request, and nothing else", () => {
		expect(envelopeFor(companyA)).toEqual({ orgId: "company_a", userId: "user_1", requestId: "req-1" });
	});

	it("leaves the role out, so a handler must re-check it instead of trusting a stale one", () => {
		expect(envelopeFor(companyA)).not.toHaveProperty("role");
	});

	it("can't be changed after it is made", () => {
		const envelope = envelopeFor(companyA) as { orgId: string };
		expect(() => {
			envelope.orgId = "company_b";
		}).toThrow(TypeError);
	});
});
