import { KeyRound } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authStore, setApiKey } from "@/lib/api";

/**
 * Show the API key prompt after a 401 response. The dashboard keeps the key in
 * sessionStorage, or in localStorage when "Remember on this device" is ticked,
 * and sends it with later API requests. Applications must protect the
 * dashboard route separately.
 */
export function KeyGate() {
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getSnapshot);
  const [draft, setDraft] = useState("");
  const [remember, setRemember] = useState(false);

  if (!auth.unauthorized) return null;

  return (
    <div className="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm flex items-center justify-center">
      <div className="border border-border bg-popover p-6 w-96 space-y-4">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4" />
          <h2 className="font-semibold">API key required</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          This deployment sets <code className="font-mono">RUNMILL_API_KEY</code>. Paste it to use
          the dashboard. Runmill keeps it in this tab until you close it.
        </p>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            setApiKey(draft.trim(), { remember });
          }}
        >
          <div className="flex gap-2">
            <Input
              type="password"
              autoFocus
              placeholder="rm_..."
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <Button type="submit" disabled={draft.trim() === ""}>
              Save
            </Button>
          </div>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            Remember on this device
          </label>
        </form>
        {auth.rejected && (
          <p className="text-xs text-status-error">The saved key was rejected. Enter another.</p>
        )}
      </div>
    </div>
  );
}
