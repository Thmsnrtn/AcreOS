import { and, eq, inArray } from "drizzle-orm";
import { organizations, teamMembers } from "@shared/schema";
import { db } from "../db";

export interface CompanyPerson {
  organizationId: number;
  userId: string;
}

export const companyPersonKey = (p: CompanyPerson): string => `${p.organizationId}:${p.userId}`;

/**
 * Of these people, each named with a company: who owns that company or is
 * active on its team right now. The rule is the one getOrCreateOrg applies to
 * a request, asked for connections that stay open between requests.
 */
export async function stillInCompany(people: CompanyPerson[]): Promise<Set<string>> {
  const asked = new Set(people.map(companyPersonKey));
  if (asked.size === 0) return new Set();
  const companyIds = [...new Set(people.map((p) => p.organizationId))];
  const userIds = [...new Set(people.map((p) => p.userId))];
  const owners = await db
    .select({ organizationId: organizations.id, userId: organizations.ownerId })
    .from(organizations)
    .where(and(inArray(organizations.id, companyIds), inArray(organizations.ownerId, userIds)));
  const team = await db
    .select({ organizationId: teamMembers.organizationId, userId: teamMembers.userId })
    .from(teamMembers)
    .where(
      and(
        inArray(teamMembers.organizationId, companyIds),
        inArray(teamMembers.userId, userIds),
        eq(teamMembers.isActive, true),
      ),
    );
  return new Set([...owners, ...team].map(companyPersonKey).filter((key) => asked.has(key)));
}
