/**
 * The nav rail's destinations, shared with the command palette so both lists
 * stay in step.
 *
 * Batches and Bulk actions sit next to each other and are deliberately not the
 * same screen. A batch is runs created together by code; a bulk action is an
 * operator operation over runs that already exist. Both read a directory hub
 * and both show progress, which is the only thing they share.
 */
import {
  Bell,
  Boxes,
  CalendarClock,
  KeyRound,
  Layers,
  ListChecks,
  type LucideIcon,
  Play,
  Settings,
  SlidersHorizontal,
  Wand2,
} from "lucide-react";

export interface Destination {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Match the path exactly, for routes that prefix others. */
  end?: boolean;
}

export const DESTINATIONS: Destination[] = [
  { to: "/runs", label: "Runs", icon: Play },
  { to: "/tasks", label: "Tasks", icon: ListChecks },
  { to: "/queues", label: "Queues", icon: Layers },
  { to: "/schedules", label: "Schedules", icon: CalendarClock },
  { to: "/batches", label: "Batches", icon: Boxes },
  { to: "/bulk", label: "Bulk actions", icon: Wand2 },
  { to: "/tokens", label: "Tokens", icon: KeyRound },
  { to: "/alerts", label: "Alerts", icon: Bell },
  { to: "/metrics", label: "Metrics", icon: SlidersHorizontal },
  { to: "/settings", label: "Settings", icon: Settings },
];
