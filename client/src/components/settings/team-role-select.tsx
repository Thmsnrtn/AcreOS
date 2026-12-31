/**
 * The role picker, for an invitation and for someone already on the team. Every
 * role comes from shared/teamRoles.ts with one line on what it can do.
 */
import { TEAM_ROLES, teamRoleLabel, toTeamRole, type TeamRole } from "@shared/teamRoles";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export function TeamRoleSelect({ value, roles, onChange, disabled, id, className, "aria-label": ariaLabel, "data-testid": testId }: {
  /** As saved. An old label shows as the role it really is. */
  value: string;
  /** The roles this person may give. The one already held always shows too: without it the box was blank. */
  roles: readonly TeamRole[];
  onChange: (role: TeamRole) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "data-testid"?: string;
}) {
  const current = toTeamRole(value);
  return (
    <Select value={current} onValueChange={(v) => onChange(toTeamRole(v))} disabled={disabled}>
      <SelectTrigger id={id} className={className} aria-label={ariaLabel} data-testid={testId}>
        {/* The name alone: the line under each choice would not fit in the box. */}
        <SelectValue>{teamRoleLabel(current)}</SelectValue>
      </SelectTrigger>
      <SelectContent className="max-w-[min(24rem,calc(100vw-2rem))]">
        {TEAM_ROLES.filter((r) => r.value === current || roles.includes(r.value)).map((r) => (
          <SelectItem key={r.value} value={r.value} textValue={r.label}>
            <span className="block">{r.label}</span>
            <span className="block whitespace-normal text-xs text-muted-foreground">{r.can}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
