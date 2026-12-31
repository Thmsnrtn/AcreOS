/**
 * The Pax skills a workflow step can offer, read from the real registry.
 *
 * The builder used to carry its own list of five, none of which was
 * registered, so whichever was picked the step did nothing. A step has no one
 * to fill in a form: all it knows is which lead, property or deal the run is
 * about. So a skill is offered for a record type only when that record's id is
 * all it needs, asked of the skill's own input rules.
 */
import { z } from "zod";
import { skillRegistry } from "./agent-skills";
import { WORKFLOW_SKILL_ID_ALIASES } from "./workflow-engine";

const ID_PARAMS = { lead: "leadId", property: "propertyId", deal: "dealId" } as const;
type SkillRecord = keyof typeof ID_PARAMS;

/**
 * enrichLead takes a lead id but works on the property linked to that lead,
 * and fails without one. A lead that has just arrived has none, so the step
 * would fail its run every time.
 */
const NEEDS_MORE_THAN_THE_RECORD: ReadonlySet<string> = new Set(["enrichLead"]);

export interface WorkflowSkillOption {
  id: string;
  name: string;
  /** The record types whose triggers can run it. */
  records: SkillRecord[];
  /** Older ids that saved workflows may still hold for the same skill. */
  aliases: string[];
}

function accepts(schema: z.ZodType, params: Record<string, unknown>): boolean {
  return schema.safeParse(params).success;
}

export function workflowSkillOptions(): WorkflowSkillOption[] {
  return skillRegistry.getAllSkills().flatMap((skill) => {
    // A skill that also accepts nothing at all is not asking about the record.
    if (NEEDS_MORE_THAN_THE_RECORD.has(skill.id) || accepts(skill.inputSchema, {})) return [];
    const records = (Object.keys(ID_PARAMS) as SkillRecord[]).filter((r) => accepts(skill.inputSchema, { [ID_PARAMS[r]]: 1 }));
    if (records.length === 0) return [];
    const aliases = Object.keys(WORKFLOW_SKILL_ID_ALIASES).filter((a) => a !== skill.id && WORKFLOW_SKILL_ID_ALIASES[a] === skill.id);
    return [{ id: skill.id, name: skill.name, records, aliases }];
  });
}
