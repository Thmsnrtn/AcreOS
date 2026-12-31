// @vitest-environment jsdom
/**
 * A role that is offered means what it says (2026-12-31). The invitation offered
 * Acquisitions, Marketing and Finance, which all act as a plain Member, then the
 * role box showed them blank; VA was never offered. The real components over the
 * real permission table.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);
vi.mock("@/hooks/use-toast", () => ({ toast: () => undefined, useToast: () => ({ toast: (t: { title?: string }) => { toasts.push(t); } }) }));

import { TeamInviteCard } from "../../client/src/components/settings/TeamInviteCard";
import { TeamRoleSelect } from "../../client/src/components/settings/team-role-select";
import { getRoleLabel } from "../../client/src/hooks/use-organization";
import { getPermissionsForRole, ROLES, type RolePermissions } from "../../server/utils/permissions";
import { INVITABLE_ROLES, TEAM_ROLES, toTeamRole } from "../../shared/teamRoles";

const OLD = ["acquisitions", "marketing", "finance"];
let writes: Array<{ url: string; body: unknown }>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => undefined;
  Element.prototype.hasPointerCapture = () => false;
  writes = [];
  toasts.length = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    writes.push({ url: String(input), body: JSON.parse(String(init?.body ?? "null")) });
    return new Response(JSON.stringify({ created: 0, invitations: [] }), { status: 201, headers: { "Content-Type": "application/json" } });
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
/** The choices the open box lists: each role's name and its line. */
async function choices(trigger: HTMLElement) {
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await settle();
  return [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent!);
}
async function invite(viewer: string, pending: unknown[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(["/api/organization/invitations"], { invitations: pending });
  client.setQueryData(["/api/me/permissions"], { role: viewer });
  await act(async () => root.render(<QueryClientProvider client={client}><TeamInviteCard /></QueryClientProvider>));
  await settle();
}
const line = (role: string) => { const r = TEAM_ROLES.find((t) => t.value === role)!; return r.label + r.can; };

describe("the one list", () => {
  it("is the list the server knows, and every role but the owner can be invited", () => {
    expect([...ROLES].sort()).toEqual(["admin", "member", "owner", "va", "viewer"]);
    expect([...INVITABLE_ROLES].sort()).toEqual(["admin", "member", "va", "viewer"]);
  });

  // Each phrase a line may use, and the permission it is about. A line that says
  // it must be right, and a role whose permission differs must not say it.
  const SAYS: Array<[RegExp, (p: RolePermissions) => boolean]> = [
    [/including billing and deleting the organization/, (p) => p.canManageBilling && p.canDeleteOrg],
    [/No billing/, (p) => !p.canManageBilling && !p.canDeleteOrg],
    [/Runs the team, settings, campaigns, imports and exports/, (p) =>
      p.canManageTeam && p.canAccessSettings && p.canCreateCampaign && p.canDeleteCampaign && p.canImportData && p.canExportData],
    [/Adds and edits records/, (p) =>
      p.canCreateLeads && p.canCreateProperties && p.canCreateDeals && p.canCreateNotes && p.canEditLeads && p.canEditProperties && p.canEditDeals && p.canEditNotes],
    [/Can't delete them, send campaigns, import or export/, (p) =>
      !p.canDeleteLeads && !p.canDeleteProperties && !p.canDeleteDeals && !p.canDeleteNotes && !p.canCreateCampaign && !p.canImportData && !p.canExportData],
    [/can't change anything/, (p) => !Object.entries(p).some(([k, v]) => v && /^can(Create|Edit|Delete|Import|Assign|Manage)/.test(k))],
    [/only the leads assigned to them/, (p) => p.viewOnlyAssignedLeads],
  ];
  it.each(TEAM_ROLES.map((r) => [r.value, r.can] as const))("what it says about %s is true in permissions.ts", (role, can) => {
    const p = getPermissionsForRole(role);
    const said = SAYS.filter(([phrase]) => phrase.test(can));
    expect(said.length, `no checked phrase in "${can}"`).toBeGreaterThan(0);
    for (const [phrase, holds] of said) expect(holds(p), `${role}: ${phrase}`).toBe(true);
    // The limit on what they see is never left unsaid.
    expect(/only the leads assigned/.test(can)).toBe(p.viewOnlyAssignedLeads);
  });
  it("a VA is a Member who sees only assigned leads, as its line says", () => {
    expect(getPermissionsForRole("va")).toEqual({ ...getPermissionsForRole("member"), viewOnlyAssignedLeads: true });
  });
  it("an old label is a Member, with a Member's access", () => {
    for (const role of OLD) {
      expect(toTeamRole(role)).toBe("member");
      expect(getRoleLabel(role)).toBe("Member");
      expect(getPermissionsForRole(role)).toEqual(getPermissionsForRole("member"));
    }
  });
});

describe("the invitation", () => {
  it("offers the owner Admin, Member, VA and Viewer, each with its line", async () => {
    await invite("owner");
    expect(await choices(el("select-invite-role")!)).toEqual(["admin", "member", "va", "viewer"].map(line));
  });
  it("does not offer Admin to an admin, whom the server would refuse", async () => {
    await invite("admin");
    expect(await choices(el("select-invite-role")!)).toEqual(["member", "va", "viewer"].map(line));
  });
  it("a pending invitation with an old label reads as Member", async () => {
    await invite("owner", [{ id: 3, email: "p@example.test", role: "finance", status: "pending", createdAt: "2026-12-30T00:00:00Z", expiresAt: "2999-01-01T00:00:00Z" }]);
    expect(el("row-invite-3")!.textContent).toContain("Member");
    expect(el("row-invite-3")!.textContent).not.toMatch(/finance/i);
  });

  async function bulk(text: string) {
    await invite("owner");
    await act(async () => [...document.querySelectorAll("button")].find((b) => /Bulk invite/.test(b.textContent!))!.click());
    const area = el<HTMLTextAreaElement>("textarea-bulk-invites")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => el("button-bulk-invite")!.click());
    await settle();
  }
  it("a pasted list with a role that means nothing invites nobody and names the real ones", async () => {
    await bulk("a@example.test\nb@example.test:finance");
    expect(writes).toEqual([]);
    expect(toasts).toMatchObject([{ title: `"finance" isn't a role you can give`, description: "Nobody was invited. Use admin, member, va, viewer." }]);
  });
  it("a pasted VA is read in capitals too", async () => {
    await bulk("a@example.test:VA");
    expect(writes).toEqual([{ url: "/api/organization/invitations", body: { invites: [{ email: "a@example.test", role: "va" }] } }]);
  });
});

describe("the role box", () => {
  const show = (value: string, roles: ReadonlyArray<(typeof TEAM_ROLES)[number]["value"]>) =>
    act(async () => root.render(<TeamRoleSelect value={value} roles={roles} onChange={() => undefined} aria-label="Role for Dana" data-testid="box" />));
  it.each(OLD)("a teammate saved as %s shows Member, never a blank box", async (role) => {
    await show(role, ["member", "va", "viewer"]);
    expect(el("box")!.textContent).toBe("Member");
  });
  it("an admin looking at another admin sees Admin, never a blank box", async () => {
    await show("admin", ["member", "va", "viewer"]);
    expect(el("box")!.textContent).toBe("Admin");
    expect(await choices(el("box")!)).toEqual(["admin", "member", "va", "viewer"].map(line));
  });
});
