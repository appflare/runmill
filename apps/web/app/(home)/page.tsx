import Link from 'next/link';

const EXAMPLE = `import { task, wait } from "runmill";

export const sendReceipt = task({
  id: "send-receipt",
  queue: "emails",
  run: async (payload: { orderId: string; to: string }, { step }) => {
    const pdf = await step.do("render", () => renderPdf(payload.orderId));
    await step.do("send", () => sendEmail(payload.to, pdf));
    await wait.for("30 days");            // parks until a Durable Object alarm fires
    await step.do("follow-up", () => sendFollowUp(payload.to));
    return { sent: true };
  },
});

// TypeScript checks this payload against sendReceipt's signature.
await sendReceipt.trigger({ orderId: "o_123", to: "a@b.c" });`;

export default function HomePage() {
  return (
    <main className="flex flex-col items-center justify-center flex-1 px-6 py-16 text-center">
      <p className="text-sm font-mono text-fd-muted-foreground mb-4">
        npm install runmill@next
      </p>
      <h1 className="text-4xl font-bold tracking-tight mb-4 max-w-2xl">
        Background jobs and durable workflows in your Cloudflare account
      </h1>
      <p className="text-fd-muted-foreground max-w-xl mb-8">
        Runmill stores run state in Durable Objects and ships with queues,
        schedules, realtime updates, alerts, and a dashboard. Your code and run
        data stay in your Cloudflare account.
      </p>
      <div className="flex gap-3 mb-12">
        <Link
          href="/docs"
          className="px-5 py-2.5 rounded-lg bg-fd-primary text-fd-primary-foreground font-medium text-sm"
        >
          Documentation
        </Link>
        <a
          href="https://github.com/appflare/runmill"
          className="px-5 py-2.5 rounded-lg border font-medium text-sm"
        >
          GitHub
        </a>
      </div>
      <pre className="text-left text-xs sm:text-sm bg-fd-card border rounded-lg p-4 overflow-x-auto max-w-2xl w-full">
        <code>{EXAMPLE}</code>
      </pre>
      <p className="text-xs text-fd-muted-foreground mt-8">
        Preview release. APIs may change before 1.0.
      </p>
    </main>
  );
}
