/** The details recorded on the Add Lead form, shown read-only on the lead. */
import type { SalesIntake } from "@/lib/leads/sales-intake.shared";

export function SalesIntakeDetails({ intake }: { intake: SalesIntake }) {
  const rows: Array<[string, string | null]> = [
    ["Industry", intake.industry || null],
    ["Lead source", intake.leadSource || null],
    ["Sales agent", intake.salesAgent.name || null],
    ["Area", intake.area],
    ["Team size", intake.teamSize],
    ["Next step", intake.nextStep],
    [
      "Follow up on",
      intake.followUpDate
        ? new Date(`${intake.followUpDate}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
        : null,
    ],
  ];
  return (
    <div className="space-y-3 text-xs">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
        {rows
          .filter(([, v]) => v)
          .map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-foreground">{value}</dd>
            </div>
          ))}
      </dl>

      {intake.needs.length > 0 && (
        <div className="space-y-1">
          <p className="text-muted-foreground">Needs</p>
          <div className="flex flex-wrap gap-1">
            {intake.needs.map((n) => (
              <span key={n} className="rounded-full border bg-muted/40 px-2 py-0.5 text-[11px]">
                {n}
              </span>
            ))}
          </div>
        </div>
      )}

      {intake.integrations.length > 0 && (
        <div className="space-y-1">
          <p className="text-muted-foreground">Integrations required</p>
          <ul className="space-y-1">
            {intake.integrations.map((i) => (
              <li key={i.kind} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-foreground">{i.kind}</span>
                <span className="text-muted-foreground">{i.tools.length ? i.tools.join(", ") : "tool not known yet"}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
