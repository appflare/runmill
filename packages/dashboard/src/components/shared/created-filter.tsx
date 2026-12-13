/**
 * The runs list's filter on when runs were listed (`since` and `until`): one
 * button that opens a popover with a relative dial ("in the last 7 days") and
 * an absolute range ("from X to Y"), the way trigger.dev shapes the same
 * control.
 *
 * The two halves are radio-exclusive because they answer the same question two
 * ways. Applying the relative half clears `from` and `to`; applying the
 * absolute half writes them and the list ignores `range` while either is set.
 * Nothing commits until Apply, so half-typed dates never reach the query.
 */
import { CalendarClock, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  fromDatetimeLocal,
  parseRange,
  RANGE_PRESETS,
  RANGE_UNITS,
  rangeLabel,
  resolveCreated,
  toDatetimeLocal,
  UNIT_LABEL,
  type RangeUnit,
} from "@/lib/created";
import { cn } from "@/lib/utils";

export interface CreatedValue {
  range: string;
  from: string;
  to: string;
}

/** Local-midnight helpers for the absolute presets. */
function startOfDay(daysAgo = 0): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime() - daysAgo * 86_400_000;
}

/** Monday-start week, matching how operators talk about "this week". */
function startOfWeek(weeksAgo = 0): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7;
  return d.getTime() - (dow + weeksAgo * 7) * 86_400_000;
}

function startOfMonth(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(1);
  return d.getTime();
}

const ABSOLUTE_PRESETS: { label: string; window: () => { from: number; to?: number } }[] = [
  { label: "Yesterday", window: () => ({ from: startOfDay(1), to: startOfDay(0) }) },
  { label: "Today", window: () => ({ from: startOfDay(0) }) },
  { label: "This week", window: () => ({ from: startOfWeek(0) }) },
  { label: "Last week", window: () => ({ from: startOfWeek(1), to: startOfWeek(0) }) },
  { label: "This month", window: () => ({ from: startOfMonth() }) },
];

function BoundRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <div className="flex items-center gap-1">
      <span className="w-8 shrink-0 text-[11px] text-muted-foreground">{label}</span>
      {/* A datetime input's intrinsic width is wider than its share of the
          row, so without min-w-0 it shoves the buttons past the popover edge. */}
      <Input
        type="datetime-local"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={`${label} instant, in local time`}
        className="h-7 min-w-0 flex-1 text-xs"
      />
      <Button
        variant="outline"
        size="sm"
        className="h-7 shrink-0 px-2 text-xs"
        onClick={() => onChange(toDatetimeLocal(Date.now()))}
      >
        Now
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="h-7 w-6 shrink-0"
        title={`Clear ${label.toLowerCase()}`}
        disabled={value === ""}
        onClick={() => onChange("")}
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

export function CreatedFilter({
  value,
  disabled,
  disabledReason,
  onChange,
}: {
  value: CreatedValue;
  /** Grey the trigger without removing it, for the tag-query case. */
  disabled?: boolean;
  disabledReason?: string;
  onChange: (next: CreatedValue) => void;
}) {
  const [open, setOpen] = useState(false);
  const window = resolveCreated(value.range, value.from, value.to);

  // The draft, rebuilt from the URL each time the popover opens.
  const [mode, setMode] = useState<"relative" | "absolute">("relative");
  const [count, setCount] = useState("7");
  const [unit, setUnit] = useState<RangeUnit>("d");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  useEffect(() => {
    if (!open) return;
    const parsed = parseRange(value.range);
    setMode(window.absolute ? "absolute" : "relative");
    setCount(String(parsed?.value ?? 24));
    setUnit(parsed?.unit ?? "h");
    setFrom(window.absolute && value.from !== "" ? toDatetimeLocal(Date.parse(value.from)) : "");
    setTo(window.absolute && value.to !== "" ? toDatetimeLocal(Date.parse(value.to)) : "");
    // The window label changes every render; the URL value is the real input.
    // biome-ignore lint: rebuild the draft only when the popover opens
  }, [open]);

  const draftRange = `${count}${unit}`;
  const relativeValid = parseRange(draftRange) !== undefined;
  const absoluteValid =
    (from !== "" || to !== "") &&
    (from === "" || fromDatetimeLocal(from) !== "") &&
    (to === "" || fromDatetimeLocal(to) !== "") &&
    (from === "" || to === "" || Date.parse(from) < Date.parse(to));
  const canApply = mode === "relative" ? relativeValid : absoluteValid;

  const apply = () => {
    if (!canApply) return;
    if (mode === "relative") {
      onChange({ range: draftRange, from: "", to: "" });
    } else {
      onChange({
        range: value.range,
        from: fromDatetimeLocal(from),
        to: fromDatetimeLocal(to),
      });
    }
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={cn("h-7 px-2 text-xs", disabled === true && "opacity-60")}
          title={disabled === true ? disabledReason : undefined}
        >
          <CalendarClock className="h-3.5 w-3.5" />
          <span className="text-muted-foreground">Listed:</span>
          {window.label}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[360px] max-w-[calc(100vw-1.5rem)] p-0"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") apply();
        }}
      >
        <div className="space-y-3 p-3">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name="created-mode"
              checked={mode === "relative"}
              onChange={() => setMode("relative")}
            />
            <span className="text-xs font-medium">Listed in the last</span>
          </label>

          <div className={cn("space-y-2", mode !== "relative" && "opacity-50")}>
            <div className="flex items-center border border-input focus-within:border-foreground/40">
              <input
                type="number"
                min={1}
                value={count}
                onFocus={() => setMode("relative")}
                onChange={(e) => setCount(e.target.value)}
                aria-label="How many of the unit"
                className="h-8 w-full min-w-0 bg-transparent px-3 font-mono text-sm focus-visible:outline-none"
              />
              <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
                {RANGE_UNITS.map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => {
                      setMode("relative");
                      setUnit(u);
                    }}
                    className={cn(
                      "px-1.5 py-0.5 text-xs",
                      unit === u && mode === "relative"
                        ? "bg-secondary font-medium text-secondary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {UNIT_LABEL[u][1]}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {RANGE_PRESETS.map((preset) => {
                const parsed = parseRange(preset);
                const active =
                  mode === "relative" && relativeValid && draftRange === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      setMode("relative");
                      setCount(String(parsed?.value ?? 1));
                      setUnit(parsed?.unit ?? "h");
                    }}
                    className={cn(
                      "border px-1 py-1 text-xs",
                      active
                        ? "border-foreground/40 bg-secondary font-medium"
                        : "border-border text-muted-foreground hover:bg-muted hover:text-foreground"
                    )}
                  >
                    {rangeLabel(preset)}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 border-t border-border pt-3">
            <input
              type="radio"
              name="created-mode"
              checked={mode === "absolute"}
              onChange={() => setMode("absolute")}
            />
            <span className="text-xs font-medium">
              Or an exact range{" "}
              <span className="font-normal text-muted-foreground">(local time)</span>
            </span>
          </label>

          <div
            className={cn("space-y-2", mode !== "absolute" && "opacity-50")}
            onFocusCapture={() => setMode("absolute")}
          >
            <BoundRow label="From" value={from} onChange={setFrom} />
            <BoundRow label="To" value={to} onChange={setTo} />
            <div className="grid grid-cols-2 gap-1.5">
              {ABSOLUTE_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => {
                    setMode("absolute");
                    const w = preset.window();
                    setFrom(toDatetimeLocal(w.from));
                    setTo(w.to === undefined ? "" : toDatetimeLocal(w.to));
                  }}
                  className="border border-border px-1 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <p className="text-[10px] text-muted-foreground">
              One side may stay empty: only From means everything after it, only To means
              the 30 days before it.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border p-2">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button size="sm" className="h-7 px-3 text-xs" disabled={!canApply} onClick={apply}>
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
