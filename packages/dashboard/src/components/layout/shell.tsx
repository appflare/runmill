/**
 * The application shell: a fixed nav rail beside the routed content.
 *
 * The rail carries the product mark, the environment switcher, the
 * destinations, and the palette trigger, so the chrome answers "where am I,
 * which environment, and where can I go" without opening anything.
 *
 * Below `lg` there is no room for a 240px rail beside a dense table, so the
 * same three things move into a top bar and a drawer: the mark and the
 * environment stay on screen, the destinations slide in over the page, and the
 * palette gets a button of its own because a phone has no mod+k to press. The
 * lists are the same lists. `DESTINATIONS` is still the only place a
 * destination is written down, and the drawer renders the identical component
 * the rail does, so the two cannot drift.
 */
import { Command, Menu, Moon, Sun } from "lucide-react";
import { useQueryState } from "nuqs";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { SignInScreen } from "@/components/sign-in-screen";
import { CommandPalette } from "@/components/layout/command-palette";
import { DESTINATIONS } from "@/components/layout/destinations";
import { Kbd } from "@/components/shared/kbd";
import { CopyButton } from "@/components/shared/run-id";
import { RunmillMark } from "@/components/shared/runmill-mark";
import { Sheet } from "@/components/shared/side-sheet";
import { DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TooltipProvider } from "@/components/ui/tooltip";
import { showCloudflareBanner } from "@/lib/admin-keys";
import { api, authStore } from "@/lib/api";
import { useEnvironments } from "@/lib/environments";
import { isDark, toggleTheme } from "@/lib/theme";
import { useKeyboardShortcut } from "@/lib/use-keyboard-shortcut";
import { envParser } from "@/lib/url-state";
import { cn } from "@/lib/utils";

/** Apple keyboards label the modifier differently from everyone else. */
const MOD_LABEL = /mac|iphone|ipad/i.test(
  typeof navigator === "undefined" ? "" : navigator.userAgent
)
  ? "cmd k"
  : "ctrl k";

export function Shell() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [dark, setDark] = useState(isDark);
  const { current, environments } = useEnvironments();
  const [env, setEnv] = useQueryState("env", envParser);
  const location = useLocation();

  // The palette toggles from anywhere, including from inside itself.
  useKeyboardShortcut(
    "mod+k",
    (e) => {
      e.preventDefault();
      setPaletteOpen((open) => !open);
    },
    { whileOverlayOpen: true, whileTyping: true }
  );

  // Arriving somewhere is the drawer's cue to leave. Keying on the path rather
  // than on the click covers the palette and every in-page link too.
  useEffect(() => setNavOpen(false), [location.pathname]);

  // A pinned `?env=` only wins while it names an environment this mount knows.
  const selected =
    env !== null && environments.some((e) => e.name === env) ? env : current?.name;

  const envSwitcher = (
    <EnvSwitcher
      selected={selected}
      environments={environments}
      isProduction={current?.isProduction === true}
      onChange={(value) => void setEnv(value)}
    />
  );

  const themeButton = (
    <button
      type="button"
      title={dark ? "Light mode" : "Dark mode"}
      aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
      onClick={() => setDark(toggleTheme())}
      className="tap flex h-9 w-9 items-center justify-center border-l border-sidebar-border text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-full flex-col bg-background text-foreground lg:flex-row">
        {/* Narrow chrome. The rail's three jobs, folded into one bar. */}
        <header className="flex h-12 shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar pl-1 pr-0 lg:hidden">
          <button
            type="button"
            onClick={() => setNavOpen(true)}
            aria-label="Open navigation"
            className="tap flex h-10 w-10 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Menu className="h-5 w-5" />
          </button>
          <Link to="/" className="flex items-center gap-2 px-1">
            <RunmillMark className="h-4 w-4 shrink-0" />
            <span className="text-sm font-semibold">Runmill</span>
          </Link>
          <div className="ml-auto flex min-w-0 items-center gap-1">
            <div className="w-[7.5rem] min-w-0 sm:w-40">{envSwitcher}</div>
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open the command palette"
              className="tap flex h-10 w-10 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Command className="h-4 w-4" />
            </button>
            {themeButton}
          </div>
        </header>

        <aside className="hidden w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar lg:flex">
          <Link
            to="/"
            className="flex h-12 items-center gap-2 border-b border-sidebar-border px-3 hover:bg-accent"
          >
            <RunmillMark className="h-[1.125rem] w-[1.125rem] shrink-0" />
            <span className="text-sm font-semibold">Runmill</span>
          </Link>

          <div className="border-b border-sidebar-border p-2">{envSwitcher}</div>

          <NavList />

          <div className="flex border-t border-sidebar-border">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="flex h-9 flex-1 items-center gap-2 px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Command className="h-4 w-4" />
              Search
              <Kbd className="ml-auto">{MOD_LABEL}</Kbd>
            </button>
            {themeButton}
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <OpenModeBanner />
          <CloudflareLoginBanner />
          <Outlet />
        </main>
      </div>

      <Sheet open={navOpen} onOpenChange={setNavOpen} side="left" className="bg-sidebar">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-sidebar-border px-3">
          <RunmillMark className="h-[1.125rem] w-[1.125rem] shrink-0" />
          <DialogTitle className="text-sm font-semibold">Runmill</DialogTitle>
        </div>
        <div className="border-b border-sidebar-border p-2">{envSwitcher}</div>
        <NavList size="touch" />
        <button
          type="button"
          onClick={() => {
            setNavOpen(false);
            setPaletteOpen(true);
          }}
          className="flex h-12 shrink-0 items-center gap-2 border-t border-sidebar-border px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Command className="h-4 w-4" />
          Search
        </button>
      </Sheet>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <SignInScreen />
    </TooltipProvider>
  );
}

/**
 * A line across the top in open mode: a local environment with no API key,
 * where every request is an admin and nobody signs in.
 */
function OpenModeBanner() {
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getSnapshot);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api.auth
      .me()
      .then((me) => {
        if (!cancelled) setOpen(me.principal?.source === "open");
      })
      .catch(() => {
        if (!cancelled) setOpen(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auth.version]);
  if (!open) return null;
  return (
    <div className="shrink-0 border-b border-status-warning/40 bg-status-warning/10 px-3 py-1.5 text-xs text-status-warning sm:px-6">
      Open mode: this environment has no API key, so anyone who can reach this local server is an admin.
    </div>
  );
}

/**
 * A line across the top for admins while Cloudflare sign-in is open: what it
 * allows, and where to close it.
 */
function CloudflareLoginBanner() {
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getSnapshot);
  const [show, setShow] = useState(false);
  useEffect(() => {
    let cancelled = false;
    Promise.all([api.auth.methods(), api.auth.me()])
      .then(([methods, me]) => {
        if (!cancelled) setShow(showCloudflareBanner(methods, me));
      })
      .catch(() => {
        if (!cancelled) setShow(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auth.version]);
  if (!show) return null;
  return (
    <div className="shrink-0 border-b border-status-warning/40 bg-status-warning/10 px-3 py-1.5 text-xs text-status-warning sm:px-6">
      Cloudflare sign-in is open: any Cloudflare API token in this account that can write Workers KV can sign in
      here as an admin. Create an admin key in{" "}
      <Link to="/settings" className="underline">
        Settings
      </Link>
      , which closes it for good.
    </div>
  );
}

/**
 * The destinations, at rail density or at finger density. One list, one
 * component, so the drawer and the rail cannot say different things.
 */
function NavList({ size = "dense" }: { size?: "dense" | "touch" }) {
  return (
    <nav className="min-h-0 flex-1 space-y-0.5 overflow-auto p-2">
      {DESTINATIONS.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          className={({ isActive }) =>
            cn(
              "flex w-full items-center gap-2 px-2 text-sm",
              size === "touch" ? "h-11" : "h-8",
              isActive
                ? "bg-secondary font-medium text-secondary-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            )
          }
        >
          <item.icon className="h-4 w-4 shrink-0" />
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}

function EnvSwitcher({
  selected,
  environments,
  isProduction,
  onChange,
}: {
  selected: string | undefined;
  environments: { name: string }[];
  isProduction: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <>
      {/* The label is rail furniture. In the top bar the switcher speaks for
          itself and the row has no height to spare. */}
      <div className="mb-1 hidden items-center gap-1.5 px-1 text-[10px] uppercase tracking-wider text-muted-foreground lg:flex">
        Environment
        {isProduction && (
          <span
            className="border border-status-warning/40 px-1 text-status-warning"
            title="This deployment serves the production environment."
          >
            prod
          </span>
        )}
      </div>
      {selected === undefined ? (
        <div className="flex h-8 items-center border border-input px-3 text-xs text-muted-foreground">
          resolving
        </div>
      ) : (
        <Select value={selected} onValueChange={onChange}>
          <SelectTrigger className="h-8 text-xs" aria-label="Environment">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {environments.map((e) => (
              <SelectItem key={e.name} value={e.name} className="text-xs">
                {e.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </>
  );
}

/** Shared header and content containers used by dashboard pages. */
export function PageHeader({ children }: { children: React.ReactNode }) {
  return (
    <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-2 sm:flex-nowrap sm:gap-4 sm:px-6 sm:py-0">
      {children}
    </header>
  );
}

export function PageMain({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex-1 overflow-auto p-3 sm:p-6", className)}>{children}</div>
  );
}

export function PageTitle({
  title,
  subtitle,
  copy,
}: {
  title: string;
  subtitle?: string;
  /** Full value the subtitle abbreviates. When set, a copy button rides along. */
  copy?: string;
}) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <div className="min-w-0">
        <h2 className="truncate font-semibold">{title}</h2>
        {subtitle && (
          <p className="group/id flex items-center gap-1 font-mono text-xs text-muted-foreground">
            <span className="truncate">{subtitle}</span>
            {copy !== undefined && <CopyButton value={copy} />}
          </p>
        )}
      </div>
    </div>
  );
}
