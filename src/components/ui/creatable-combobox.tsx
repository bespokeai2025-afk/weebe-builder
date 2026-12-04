/**
 * A dropdown you can also type into: pick from the list, or type something new and add it.
 * `multiple` keeps several values and shows them as removable chips.
 */
import * as React from "react";
import { Check, ChevronsUpDown, Plus, X } from "lucide-react";

import { cn } from "@/lib/utils";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

type Common = {
  id?: string;
  options: string[];
  placeholder?: string;
  searchPlaceholder?: string;
  /** e.g. "industry" → "Add “Bakery” as a new industry". */
  noun?: string;
  disabled?: boolean;
  className?: string;
  "aria-invalid"?: boolean;
};

type Single = Common & { multiple?: false; value: string; onChange: (value: string) => void };
type Multi = Common & { multiple: true; value: string[]; onChange: (value: string[]) => void };

const norm = (s: string) => s.trim().replace(/\s+/g, " ");
const same = (a: string, b: string) => norm(a).toLowerCase() === norm(b).toLowerCase();

export function CreatableCombobox(props: Single | Multi) {
  const { id, options, placeholder = "Select or type…", searchPlaceholder, noun, disabled, className } = props;
  const [open, setOpen] = React.useState(false);
  const [search, setSearch] = React.useState("");

  const selected = props.multiple ? props.value : props.value ? [props.value] : [];
  const isSelected = (o: string) => selected.some((s) => same(s, o));
  // Values typed earlier stay choosable even if the option list doesn't have them.
  const all = [...options, ...selected.filter((s) => !options.some((o) => same(o, s)))];
  const typed = norm(search);
  const canCreate = typed.length > 0 && !all.some((o) => same(o, typed));

  const choose = (raw: string) => {
    const v = norm(raw);
    if (!v) return;
    if (props.multiple) {
      props.onChange(isSelected(v) ? props.value.filter((s) => !same(s, v)) : [...props.value, v]);
      setSearch("");
    } else {
      props.onChange(same(props.value, v) ? "" : v);
      setSearch("");
      setOpen(false);
    }
  };

  const remove = (v: string) => {
    if (props.multiple) props.onChange(props.value.filter((s) => !same(s, v)));
    else props.onChange("");
  };

  return (
    <div className={cn("space-y-1.5", className)}>
      {/* modal: lets the list scroll when this sits inside a dialog */}
      <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setSearch(""); }} modal>
        <PopoverTrigger asChild>
          <button
            id={id}
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-invalid={props["aria-invalid"]}
            disabled={disabled}
            className={cn(
              "flex h-8 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 text-left text-sm",
              "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              "aria-[invalid=true]:border-destructive",
            )}
          >
            <span className={cn("truncate", !props.multiple && props.value ? "text-foreground" : "text-muted-foreground")}>
              {props.multiple
                ? props.value.length
                  ? `${props.value.length} selected — add more`
                  : placeholder
                : props.value || placeholder}
            </span>
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 opacity-50" />
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-[--radix-popover-trigger-width] min-w-[220px] p-0" align="start">
          <Command>
            <CommandInput
              value={search}
              onValueChange={setSearch}
              placeholder={searchPlaceholder ?? (noun ? `Search or type a new ${noun}…` : "Search or type…")}
              onKeyDown={(e) => {
                // Enter on text that isn't in the list adds it.
                if (e.key === "Enter" && canCreate) {
                  e.preventDefault();
                  choose(typed);
                }
              }}
            />
            <CommandList className="max-h-60">
              {!canCreate && <CommandEmpty>Nothing found.</CommandEmpty>}
              {canCreate && (
                <CommandGroup forceMount>
                  <CommandItem forceMount value={`__create__ ${typed}`} onSelect={() => choose(typed)}>
                    <Plus className="mr-2 h-3.5 w-3.5" />
                    Add “{typed}”{noun ? ` as a new ${noun}` : ""}
                  </CommandItem>
                </CommandGroup>
              )}
              <CommandGroup>
                {all.map((o) => (
                  <CommandItem key={o} value={o} onSelect={() => choose(o)}>
                    <Check className={cn("mr-2 h-3.5 w-3.5", isSelected(o) ? "opacity-100" : "opacity-0")} />
                    {o}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>

      {props.multiple && props.value.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {props.value.map((v) => (
            <span key={v} className="inline-flex items-center gap-1 rounded-full border bg-muted/40 py-0.5 pl-2 pr-1 text-[11px]">
              {v}
              <button
                type="button"
                onClick={() => remove(v)}
                disabled={disabled}
                className="rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label={`Remove ${v}`}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
