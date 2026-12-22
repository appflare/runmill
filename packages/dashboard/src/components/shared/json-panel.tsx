/**
 * A titled JSON card with copy and expand affordances. `grow` lets it fill the
 * remaining height of a flex column instead of capping at a fixed height,
 * which is what makes payload and output panels use the space a wide inspector
 * gives them.
 */
import { HIDDEN_FOR_ROLE } from "@/lib/role";
import { Check, Copy, Maximize2, Minimize2 } from "lucide-react";
import { useEffect, useState } from "react";
import { JsonViewer } from "@/components/shared/json-viewer";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function JsonPanel({
  title,
  data,
  className,
  /** Fill the parent flex column instead of capping at a fixed height. */
  grow = false,
  /** The server withheld this value from the signed-in role: say so, rather than show it empty. */
  hidden = false,
}: {
  title: string;
  data: unknown;
  className?: string;
  grow?: boolean;
  hidden?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [full, setFull] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // Escape leaves the fullscreen view, matching every other overlay here.
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setFull(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full]);

  const copy = () => {
    void navigator.clipboard?.writeText(JSON.stringify(data, null, 2));
    setCopied(true);
  };

  const panel = (
    <div
      className={cn(
        // `min-w-0` matters more than it looks: a flex or grid child sizes to
        // its content by default, so one long JSON line would widen the pane it
        // sits in and take the page's horizontal scrollbar with it. Pinned to
        // zero, the line scrolls inside the panel instead.
        "min-w-0 border border-border bg-card",
        grow && !full && "flex min-h-0 flex-1 flex-col",
        full && "flex min-h-0 flex-1 flex-col",
        !full && className
      )}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          {title}
        </span>
        <span className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title="Copy JSON"
            onClick={copy}
          >
            {copied ? (
              <Check className="h-3 w-3 text-status-success" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title={full ? "Close fullscreen" : "Expand to fullscreen"}
            onClick={() => setFull((f) => !f)}
          >
            {full ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </Button>
        </span>
      </div>
      <div className={cn("overflow-auto", grow || full ? "min-h-0 flex-1" : "max-h-44")}>
        {hidden ? (
          <p className="p-3 text-xs italic text-muted-foreground">{HIDDEN_FOR_ROLE}</p>
        ) : (
          <JsonViewer data={data} className="[&>div]:p-3 [&>div]:text-xs [&>div]:max-h-none" />
        )}
      </div>
    </div>
  );

  if (!full) return panel;
  return (
    <>
      {/* Keep the layout slot occupied so the column does not collapse. */}
      <div className={cn(grow && "min-h-0 flex-1", className)} />
      <div className="fixed inset-0 z-50 flex flex-col bg-background/95 p-3 sm:p-6">{panel}</div>
    </>
  );
}
