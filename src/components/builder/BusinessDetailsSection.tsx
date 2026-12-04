/**
 * "Business details": the agent's own variables — {{business_name}}, {{agent_name}} … — with the
 * value used on every call. A value passed with a call (CRM, dialer, test form) wins.
 */
import { useMemo, useState } from "react";
import { Building2, ChevronDown, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { useBuilderStore } from "@/lib/builder/store";
import { normalizeVariableName, type AgentDefaultVariable } from "@/lib/builder/default-variables.shared";
import { unknownTemplateVars } from "@/lib/builder/flow-variables";

export function BusinessDetailsSection() {
  const list = useBuilderStore((s) => s.settings.defaultVariables) ?? [];
  const setSettings = useBuilderStore((s) => s.setSettings);
  const nodes = useBuilderStore((s) => s.nodes);
  const declared = useBuilderStore((s) => s.variables);
  const [newName, setNewName] = useState("");

  const save = (next: AgentDefaultVariable[]) => setSettings({ defaultVariables: next });
  const update = (i: number, patch: Partial<AgentDefaultVariable>) =>
    save(list.map((v, idx) => (idx === i ? { ...v, ...patch } : v)));
  const remove = (i: number) => save(list.filter((_, idx) => idx !== i));
  const add = (raw: string) => {
    const name = normalizeVariableName(raw);
    if (!name) return;
    if (list.some((v) => v.name === name)) {
      toast.info(`{{${name}}} is already here`);
      return;
    }
    save([...list, { name, value: "" }]);
    setNewName("");
  };
  // Offered as one-click adds: {{variables}} the prompts use that nothing defines yet.
  const unused = useMemo(
    () => [...new Set(unknownTemplateVars(nodes, declared, list).map((h) => h.name))].slice(0, 12),
    [nodes, declared, list],
  );

  return (
    <Collapsible className="rounded-lg border border-border dark:border-white/[0.06] bg-muted/20 dark:bg-white/[0.01]">
      <CollapsibleTrigger className="group flex w-full min-h-[44px] items-center justify-between px-2.5 py-0 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors">
        <span className="flex items-center gap-1.5">
          <Building2 className="h-3 w-3" />
          Business details
        </span>
        <span className="flex items-center gap-1.5">
          <span className="text-[10px] tabular-nums">{list.length}</span>
          <ChevronDown className="h-3 w-3 shrink-0 transition-transform duration-200 group-data-[state=open]:rotate-180" />
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 px-2.5 pb-2.5">
        <p className="text-[10px] leading-snug text-muted-foreground">
          Use these in any prompt, e.g. <code className="font-mono">{"{{business_name}}"}</code>. The value here is used
          on every call unless the call brings its own.
        </p>

        <div className="space-y-1.5">
          {list.map((v, i) => (
            <div key={v.name} className="space-y-1 rounded border bg-muted/30 p-1.5">
              <div className="flex items-center gap-1">
                <code className="flex-1 truncate font-mono text-[10px]">{`{{${v.name}}}`}</code>
                <button
                  type="button"
                  onClick={() => remove(i)}
                  className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  title={`Remove {{${v.name}}}`}
                  aria-label={`Remove ${v.name}`}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
              <Input
                value={v.value}
                onChange={(e) => update(i, { value: e.target.value })}
                placeholder="Value used on calls"
                className="h-6 text-[10px]"
                aria-label={`Value for ${v.name}`}
              />
              {!v.value.trim() && <p className="text-[9px] text-amber-600 dark:text-amber-400">No value yet — calls will have nothing to say here.</p>}
            </div>
          ))}
        </div>

        <form
          className="flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            add(newName);
          }}
        >
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="New variable, e.g. business name"
            className="h-6 text-[10px]"
          />
          <button
            type="submit"
            className="flex h-6 shrink-0 items-center gap-0.5 rounded border px-1.5 text-[10px] hover:bg-muted"
            disabled={!normalizeVariableName(newName)}
          >
            <Plus className="h-3 w-3" />
            Add
          </button>
        </form>

        {unused.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[9px] text-muted-foreground">Used in prompts, not set:</span>
            {unused.map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => add(n)}
                className="rounded-full border px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                + {n}
              </button>
            ))}
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
