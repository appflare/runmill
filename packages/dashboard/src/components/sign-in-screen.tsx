import { KeyRound, ShieldCheck, Terminal } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { CopyButton } from "@/components/shared/run-id";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, authStore, insecureOrigin, keyLastsUntilReload, signInWithKey, type AuthMethods } from "@/lib/api";
import { signInHref } from "@/lib/sign-in";

/**
 * The sign-in screen, shown after Runmill answers 401. It is built from
 * `GET /api/auth/methods`: the `runmill login` command for this mount, which
 * opens the dashboard signed in (with a key, or with the user's Cloudflare
 * login while a fresh deployment's Cloudflare sign-in is open), and **Paste
 * an API key**, which exchanges the key for a session cookie and keeps
 * nothing in the browser. With Cloudflare Access, **Sign in with Cloudflare
 * Access** is a page load of the mount's login path, which Access covers and
 * which comes back here signed in.
 */

export function SignInScreen() {
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getSnapshot);
  const [methods, setMethods] = useState<AuthMethods | undefined>(undefined);
  const [methodsError, setMethodsError] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!auth.unauthorized) return;
    let cancelled = false;
    api.auth
      .methods()
      .then((m) => {
        if (!cancelled) setMethods(m);
      })
      .catch((err: unknown) => {
        if (!cancelled) setMethodsError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [auth.unauthorized]);

  if (!auth.unauthorized) return null;

  const hasKey = methods === undefined || methods.methods.includes("key");

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md space-y-5 border border-border bg-popover p-6">
        <div>
          <h2 className="font-semibold">Sign in to Runmill</h2>
          {methods && (
            <p className="mt-1 text-sm text-muted-foreground">
              Environment <span className="font-mono">{methods.environment}</span>
              {methods.isProduction ? " (production)" : ""}
            </p>
          )}
        </div>

        {auth.notice && <p className="text-sm text-muted-foreground">{auth.notice}</p>}
        {methodsError && <p className="text-sm text-status-error">{methodsError}</p>}

        {methods?.signIn !== undefined && (
          <section className="space-y-2">
            {methods.signIn.error !== undefined ? (
              <p className="text-sm text-status-error">
                Signing in with {methods.signIn.label} can't work yet: {methods.signIn.error}
              </p>
            ) : (
              <Button asChild className="w-full">
                {/* A top-level navigation: the proxy signs in on a page load, never through fetch. */}
                <a href={signInHref(methods.signIn.login, window.location)}>
                  <ShieldCheck className="mr-2 h-4 w-4" />
                  Sign in with {methods.signIn.label}
                </a>
              </Button>
            )}
          </section>
        )}

        {methods?.methods.includes("jwt") && methods.loginUrl === undefined && (
          <p className="text-sm text-muted-foreground">
            This mount also accepts the token your identity provider or proxy puts on each request. Sign in there, then
            reload this page.
          </p>
        )}

        {methods?.loginUrl !== undefined && (
          // The host app signs people in itself (`authorize`): its own sign-in
          // page, then back here, where its session is what Runmill asks about.
          <section className="space-y-2">
            <Button asChild className="w-full">
              <a href={methods.loginUrl}>Sign in to the app</a>
            </Button>
          </section>
        )}

        {methods && (
          <section className="space-y-2">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Terminal className="h-4 w-4" />
              From a terminal
            </div>
            <p className="text-sm text-muted-foreground">
              {methods.cloudflareLogin === "open" ? (
                <>
                  Run this in a terminal signed in to Cloudflare (<code className="font-mono">npx wrangler login</code>,{" "}
                  <code className="font-mono">cf auth login</code>, or <code className="font-mono">CLOUDFLARE_API_TOKEN</code>;
                  with several <code className="font-mono">cf</code> profiles, add{" "}
                  <code className="font-mono">--cf-profile &lt;name&gt;</code>). It proves you can reach this Worker's
                  account and opens this dashboard signed in, until the first admin key is created.
                </>
              ) : (
                <>
                  Run this with the API key in <code className="font-mono">RUNMILL_API_KEY</code>, which keeps it out of
                  your shell history. It opens this dashboard signed in.
                </>
              )}
            </p>
            <div className="group/id flex items-center gap-2 border border-border bg-muted px-2 py-1.5">
              <code className="min-w-0 flex-1 truncate font-mono text-xs">{methods.login}</code>
              <CopyButton value={methods.login} />
            </div>
          </section>
        )}

        {hasKey && (
          <section className="space-y-2">
            <div className="flex items-center gap-2 text-sm font-medium">
              <KeyRound className="h-4 w-4" />
              Paste an API key
            </div>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                setBusy(true);
                setError(undefined);
                void signInWithKey(draft.trim()).then((result) => {
                  setBusy(false);
                  if (result.ok) setDraft("");
                  else setError(result.error);
                });
              }}
            >
              <Input
                type="password"
                autoFocus
                autoComplete="off"
                placeholder="RUNMILL_API_KEY"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <Button type="submit" disabled={busy || draft.trim() === ""}>
                Sign in
              </Button>
            </form>
            <p className="text-xs text-muted-foreground">
              {insecureOrigin()
                ? "Sessions need https or localhost, so at this address the key is kept in this tab's memory only. Reloading the page signs you out, and you paste the key again."
                : keyLastsUntilReload()
                  ? "This browser did not keep the session cookie, so the key is kept in this tab's memory only. Reloading the page signs you out, and you paste the key again."
                  : "The key is exchanged for a session that lasts 24 hours. The browser does not keep it."}
            </p>
            {error && <p className="text-xs text-status-error">{error}</p>}
          </section>
        )}
      </div>
    </div>
  );
}
