// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const created = vi.fn();
vi.mock("@/lib/leads/sales-intake.functions", () => ({
  getSalesIntakeOptions: vi.fn(async () => ({
    industries: ["Plumbing"], leadSources: ["Referral"], teamSizes: [], needs: [], integrationKinds: [],
    outOfHours: [], phoneSetups: [], callAnswerers: [], businessStructures: [], plans: [],
    salesAgents: [{ name: "Priya", userId: "00000000-0000-4000-8000-000000000001" }],
    me: { name: "Priya", userId: "00000000-0000-4000-8000-000000000001" },
    lists: { industries: [], leadSources: [], teamSizes: [], needs: [], integrationKinds: [], outOfHours: [], phoneSetups: [], callAnswerers: [], businessStructures: [], plans: [] },
  })),
  createSalesLead: vi.fn(async (input: unknown) => {
    created(input);
    return { status: "created", id: "lead-1", assignWarning: null };
  }),
  saveSalesIntakeLists: vi.fn(),
}));

import { AddLeadDialog } from "@/components/leads/AddLeadDialog";

// jsdom has neither; the pick-or-type list (cmdk) uses both.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= function () {};

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <AddLeadDialog open onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  );
  return { onOpenChange };
}

beforeEach(() => created.mockReset());
afterEach(() => cleanup());

describe("Add Lead form", () => {
  it("opens on Essentials, lists every section, and says only Essentials are required", async () => {
    setup();
    for (const name of ["Essentials", "Business", "Services & prices", "Calls & hours", "Needs & setup", "Deal & next steps"]) {
      expect(screen.getAllByRole("button", { name: new RegExp(name.replace("&", "&")) }).length).toBeGreaterThan(0);
    }
    expect(screen.getByLabelText(/Contact name/)).toBeTruthy();
    expect(screen.getByText(/are required/)).toBeTruthy();
  });

  it("moves between sections with Next and Back", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: /Next: Business/ }));
    expect(screen.getByLabelText(/Company registration number/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Next: Services & prices/ }));
    expect(screen.getByText(/No services yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Add a service/ }));
    expect(screen.getByLabelText("Service 1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByLabelText(/Company registration number/)).toBeTruthy();
  });

  it("on Add lead with essentials missing, goes back to Essentials and says what's needed", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: /Next: Business/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add lead" }));
    expect(screen.getByLabelText(/Contact name/)).toBeTruthy();
    expect(screen.getByText(/Still needed: Contact name, Mobile number, Business name, Industry, Lead source/)).toBeTruthy();
    expect(created).not.toHaveBeenCalled();
  });

  it("saves with just the essentials, keeping anything filled in other sections", async () => {
    const { onOpenChange } = setup();
    await waitFor(() => expect(screen.getByText("Priya")).toBeTruthy()); // sales agent pre-filled
    fireEvent.change(screen.getByLabelText(/Contact name/), { target: { value: "Dave Jones" } });
    fireEvent.change(screen.getByLabelText(/Mobile number/), { target: { value: "07700 900123" } });
    fireEvent.change(screen.getByLabelText(/Business name/), { target: { value: "Jones Plumbing" } });
    expect((screen.getByLabelText(/Contact name/) as HTMLInputElement).value).toBe("Dave Jones");
    // Industry and source are pick-or-type lists; set them through the draft by typing into the search.
    for (const [label, value] of [[/Industry/, "Plumbing"], [/Lead source/, "Referral"]] as const) {
      fireEvent.click(screen.getByLabelText(label));
      fireEvent.click(await screen.findByRole("option", { name: value }));
    }
    fireEvent.click(screen.getByRole("button", { name: /Calls & hours/ }));
    fireEvent.change(screen.getByLabelText(/Opening hours/), { target: { value: "Mon–Fri 8–5" } });
    fireEvent.click(screen.getByRole("button", { name: "Add lead" }));
    const problems = screen.queryAllByText(/^Still needed|^Check:/);
    if (problems.length) throw new Error(`form refused (onOpenChange calls: ${JSON.stringify(onOpenChange.mock.calls)}): ${problems.map((p) => p.textContent).join(" | ")}`);
    await waitFor(() => expect(created).toHaveBeenCalled());
    const draft = (created.mock.calls[0]![0] as { data: { draft: Record<string, any> } }).data.draft;
    expect(draft.full_name).toBe("Dave Jones");
    expect(draft.industry).toBe("Plumbing");
    expect(draft.operations.openingHours).toBe("Mon–Fri 8–5");
  });
});
