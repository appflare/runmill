/**
 * Sheets: panels docked to an edge, built on the same Radix dialog the modals
 * use, so they trap focus, close on Escape, and report themselves as an open
 * overlay to the keyboard shortcut helper. Replay and other editors open here
 * instead of in a centred modal, because they sit beside the run they act on.
 *
 * A right sheet is a right sheet only where there is room for one. Below the
 * `sm` breakpoint it fills the screen instead, which is the same panel with the
 * same contents and the same close affordance, so nothing branches in the
 * callers and nothing about the state it edits depends on the width.
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import {
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** Which edge the panel is docked to, and what it does when the screen is small. */
export type SheetSide = "right" | "left" | "bottom";

const SIDE_CLASS: Record<SheetSide, string> = {
  // Full screen on a phone, a 560px right panel from `sm` up.
  right:
    "inset-0 w-full sm:inset-y-0 sm:left-auto sm:right-0 sm:w-[560px] sm:max-w-[92vw] sm:border-l",
  // The nav drawer. It stays a drawer at every width it is shown at, because a
  // full-screen nav would hide the page it is navigating away from.
  left: "inset-y-0 left-0 w-[17rem] max-w-[85vw] border-r",
  // A bottom sheet keeps the context above it visible, which is what makes it
  // the right shape for something that annotates the page rather than replaces it.
  bottom: "inset-x-0 bottom-0 max-h-[85dvh] border-t",
};

/**
 * The bare docked panel: positioning, the overlay, and focus handling. Compose
 * a header into it, or use `SideSheet` for the titled version.
 */
export function Sheet({
  open,
  onOpenChange,
  side = "right",
  className,
  children,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: SheetSide;
  className?: string;
  children: ReactNode;
  /**
   * Where focus goes on close. Radix returns it to a `Dialog.Trigger`, and a
   * sheet opened from state has none, so a caller that wants focus back on
   * what opened it handles this.
   */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content
          onCloseAutoFocus={onCloseAutoFocus}
          className={cn(
            "fixed z-50 flex flex-col border-border bg-background shadow-2xl focus:outline-none",
            SIDE_CLASS[side],
            className
          )}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPortal>
    </DialogPrimitive.Root>
  );
}

export function SideSheet({
  open,
  onOpenChange,
  title,
  description,
  icon,
  footer,
  children,
  className,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  /** Pinned to the bottom edge, for the confirm and cancel pair. */
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      className={className}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3">
        {icon}
        <div className="min-w-0">
          <DialogTitle className="text-sm font-semibold">{title}</DialogTitle>
          {description !== undefined && (
            <DialogDescription className="font-mono text-[11px]">
              {description}
            </DialogDescription>
          )}
        </div>
        <DialogPrimitive.Close className="tap ml-auto flex items-center justify-center text-muted-foreground hover:text-foreground">
          <X className="h-4 w-4" />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">{children}</div>

      {footer !== undefined && (
        <div className="safe-bottom flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3 [--safe-pad:0.75rem]">
          {footer}
        </div>
      )}
    </Sheet>
  );
}
