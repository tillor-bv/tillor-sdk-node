import { describe, expect, it } from "vitest";
import { Tillor, TillorConfigurationError, type PaymentGroup, type PaymentGroupWithRelations } from "../src/index.js";

/** A fetch double that records every call and answers with a fixed JSON body. */
function fakeFetch(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

const meta = { page: 1, limit: 5, total: 1, pageCount: 1, from: 1, to: 1, durationMs: 1, hasNextPage: false, hasPreviousPage: false, nextPage: null, previousPage: null };
const group: PaymentGroup = {
  id: "pg_1",
  name: "Shift 12",
  description: null,
  status: "OPEN",
  invoiceId: null,
  assignedAt: null,
  metadata: { externalShiftId: "shift-12", register: { id: 3 } },
  createdAt: "2026-12-16T10:00:00.000Z",
  updatedAt: "2026-12-16T10:00:00.000Z",
};

describe("query strings the API parses", () => {
  it("sends a metadata filter in bracket notation", async () => {
    const { calls, fetch } = fakeFetch({ items: [group], meta });
    const tillor = new Tillor({ apiKey: "k", organization: "camping-de-vlasaard", fetch });
    const page = await tillor.paymentGroups.page({ metadata: { externalShiftId: "shift-12" }, limit: 5, sortBy: "createdAt" });
    expect(calls[0].url).toBe("https://api.tillor.eu/orgs/camping-de-vlasaard/payment-groups?metadata[externalShiftId]=shift-12&limit=5&sortBy=createdAt");
    expect(page.items[0].id).toBe("pg_1");
  });

  it("sends enum lists, {in, notIn}, date ranges, numeric ranges and null", async () => {
    const { calls, fetch } = fakeFetch({ items: [], meta });
    const tillor = new Tillor({ apiKey: "k", organization: "o", fetch });
    await tillor.invoices.page({
      paymentStatus: ["UNPAID", "PARTIALLY_PAID"],
      status: { in: ["BOOKED"], notIn: ["DRAFT"] },
      createdAt: { from: "2026-01-01T00:00:00.000Z", to: "2026-12-31T23:59:59.000Z" },
      amountTotal: { or: [{ min: 10, max: 20 }, { eq: 50 }] },
      dueDate: null,
      include: ["customer", "items"],
      search: "Peeters & zn",
    });
    expect(new URL(calls[0].url).search).toBe(
      "?paymentStatus=UNPAID&paymentStatus=PARTIALLY_PAID&status[in][0]=BOOKED&status[notIn][0]=DRAFT" +
        "&createdAt[from]=2026-01-01T00%3A00%3A00.000Z&createdAt[to]=2026-12-31T23%3A59%3A59.000Z" +
        "&amountTotal[or][0][min]=10&amountTotal[or][0][max]=20&amountTotal[or][1][eq]=50&dueDate=null" +
        "&include=customer&include=items&search=Peeters%20%26%20zn",
    );
  });

  it("throws instead of dropping a value it cannot send", async () => {
    const { calls, fetch } = fakeFetch({ items: [], meta });
    const tillor = new Tillor({ apiKey: "k", organization: "o", fetch });
    await expect(tillor.invoices.page({ status: { in: [] } })).rejects.toThrow(TillorConfigurationError);
    await expect(tillor.paymentGroups.page({ metadata: { bad: () => 1 } })).rejects.toThrow(/function/);
    await expect(tillor.paymentGroups.page({ nope: 1 } as never)).rejects.toThrow(/unknown query parameter "nope"/);
    expect(calls).toHaveLength(0);
  });

  it("leaves out an empty include list, but throws on an empty filter list", async () => {
    const { calls, fetch } = fakeFetch({ items: [], meta });
    const tillor = new Tillor({ apiKey: "k", organization: "o", fetch });
    await tillor.invoices.page({ include: [], limit: 5 });
    expect(new URL(calls[0].url).search).toBe("?limit=5");
    await expect(tillor.invoices.page({ paymentStatus: [] })).rejects.toThrow(/"paymentStatus" is an empty list/);
    await expect(tillor.invoices.page({ status: { in: [] } })).rejects.toThrow(/"status\[in\]" is an empty list/);
    expect(calls).toHaveLength(1);
  });

  it("returns plain JSON: free-form metadata as an object, dates as ISO strings", async () => {
    const { fetch } = fakeFetch(group);
    const tillor = new Tillor({ apiKey: "k", organization: "o", fetch });
    const got: PaymentGroupWithRelations = await tillor.paymentGroups.get("pg_1");
    expect(got.metadata).toEqual({ externalShiftId: "shift-12", register: { id: 3 } });
    expect(Object.getPrototypeOf(got.metadata)).toBe(Object.prototype);
    const created: string = got.createdAt;
    expect(created).toBe("2026-12-16T10:00:00.000Z");
    const name: string = got.name;
    expect(name).toBe("Shift 12");
  });

  it("sends a JSON body as plain JSON", async () => {
    const { calls, fetch } = fakeFetch(group, 201);
    const tillor = new Tillor({ apiKey: "k", organization: "o", fetch });
    const created = await tillor.paymentGroups.create({ name: "Shift 12", metadata: { externalShiftId: "shift-12" } });
    expect(created.id).toBe("pg_1");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ name: "Shift 12", metadata: { externalShiftId: "shift-12" } });
    expect(new Headers(calls[0].init.headers).get("content-type")).toBe("application/json");
  });
});

describe("baseUrl", () => {
  const cases: [string, string][] = [
    ["https://api.tillor.eu", "https://api.tillor.eu/orgs/o/payment-groups/pg_1"],
    ["https://api.tillor.eu/", "https://api.tillor.eu/orgs/o/payment-groups/pg_1"],
    ["https://tillor.eu/api", "https://tillor.eu/api/orgs/o/payment-groups/pg_1"],
    ["https://tillor.eu/api/", "https://tillor.eu/api/orgs/o/payment-groups/pg_1"],
    ["https://tillor.eu", "https://tillor.eu/api/orgs/o/payment-groups/pg_1"],
    ["http://localhost:3000/api", "http://localhost:3000/api/orgs/o/payment-groups/pg_1"],
    ["https://staging.tillor.eu/api", "https://staging.tillor.eu/api/orgs/o/payment-groups/pg_1"],
    // Only tillor.eu itself gets /api added; any other host is taken as the API root as given.
    ["https://tillor.test", "https://tillor.test/orgs/o/payment-groups/pg_1"],
  ];
  for (const [baseUrl, expected] of cases) {
    it(`calls ${expected} for ${baseUrl}`, async () => {
      const { calls, fetch } = fakeFetch(group);
      await new Tillor({ apiKey: "k", organization: "o", baseUrl, fetch }).paymentGroups.get("pg_1");
      expect(calls[0].url).toBe(expected);
    });
  }
});
