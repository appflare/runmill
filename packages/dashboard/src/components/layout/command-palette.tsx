/**
 * Command palette, opened with mod+k from the shell.
 *
 * Three things live here: pasting a run id jumps straight to that run, typing
 * a few letters of a task id opens the runs list filtered to it, and the
 * destinations of the nav rail are reachable without the mouse. Matching is
 * fuzzy because it is cmdk's, so "brec" finds "billing.reconcile".
 */
import { LogOut, Moon, Play, Search, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { isRunId } from "runmill/client";
import { DESTINATIONS } from "@/components/layout/destinations";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { api, signOut, type TaskInfo } from "@/lib/api";
import { isDark, toggleTheme } from "@/lib/theme";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [tasks, setTasks] = useState<TaskInfo[]>([]);

  // The registry is small and static between deploys, so one fetch per open
  // session is enough. A rejected fetch leaves the task group empty; the key
  // prompt that a 401 raises is the fix.
  useEffect(() => {
    if (!open || tasks.length > 0) return;
    let cancelled = false;
    api.tasks
      .list()
      .then((list) => {
        if (!cancelled) setTasks(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, tasks.length]);

  const go = (to: string) => {
    onOpenChange(false);
    setQuery("");
    navigate(to);
  };

  /** A sign out the server didn't confirm: Settings says why, and the page stays signed in. */
  const signOutFailed = (result: Awaited<ReturnType<typeof signOut>>) => {
    if (!result.ok) navigate("/settings", { state: { signOutError: result.error } });
  };

  const trimmed = query.trim();
  // Run ids are TypeIDs: `run_` plus a base32 UUIDv7. Anything else typed here
  // is treated as a search term, never as a route.
  const runIdTyped = isRunId(trimmed);
  const looksLikeRunId = trimmed.toLowerCase().startsWith("run_");

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput
        placeholder="Search tasks and pages, or paste a run id..."
        value={query}
        onValueChange={setQuery}
      />
      <CommandList>
        <CommandEmpty>No results.</CommandEmpty>
        {runIdTyped && (
          <CommandGroup heading="Runs">
            <CommandItem value={trimmed} onSelect={() => go(`/runs/${trimmed}`)}>
              <Search className="h-4 w-4 mr-2" />
              Open run <span className="font-mono ml-1">{trimmed}</span>
            </CommandItem>
          </CommandGroup>
        )}
        {looksLikeRunId && !runIdTyped && (
          <CommandGroup heading="Runs">
            <CommandItem value={trimmed} disabled className="text-muted-foreground">
              <Search className="h-4 w-4 mr-2" />
              Not a complete run id yet
            </CommandItem>
          </CommandGroup>
        )}
        {tasks.length > 0 && (
          <CommandGroup heading="Tasks">
            {tasks.map((task) => (
              <CommandItem
                key={task.id}
                value={`${task.id} ${task.queue}`}
                onSelect={() => go(`/runs?task=${encodeURIComponent(task.id)}`)}
              >
                <Play className="h-4 w-4 mr-2" />
                <span className="font-mono">{task.id}</span>
                <span className="ml-auto text-xs text-muted-foreground">{task.queue}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup heading="Navigate">
          {DESTINATIONS.map((destination) => (
            <CommandItem
              key={destination.to}
              value={destination.label}
              onSelect={() => go(destination.to)}
            >
              <destination.icon className="h-4 w-4 mr-2" />
              {destination.label}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Theme">
          <CommandItem
            value="toggle theme dark light"
            onSelect={() => {
              toggleTheme();
              onOpenChange(false);
            }}
          >
            {isDark() ? <Sun className="h-4 w-4 mr-2" /> : <Moon className="h-4 w-4 mr-2" />}
            Toggle theme
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading="Session">
          <CommandItem
            value="sign out session log out"
            onSelect={() => {
              // Ends this browser's session on the server and shows the
              // sign-in screen. A failure is shown on Settings, still signed in.
              void signOut().then(signOutFailed);
              onOpenChange(false);
            }}
          >
            <LogOut className="h-4 w-4 mr-2" />
            Sign out
          </CommandItem>
          <CommandItem
            value="sign out everywhere every session"
            onSelect={() => {
              void signOut({ everywhere: true }).then(signOutFailed);
              onOpenChange(false);
            }}
          >
            <LogOut className="h-4 w-4 mr-2" />
            Sign out everywhere
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
