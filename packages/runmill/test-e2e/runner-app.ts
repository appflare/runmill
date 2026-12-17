/**
 * An app that serves one task by connecting to the engine at RUNMILL_URL as
 * a runner (`connect` from runmill/node), as a Node.js or Bun process does.
 * The dev-server suite starts it beside a server and runs the task.
 */
import { task } from "../src/index";
import { connect } from "../src/node";

export const shout = task({
  id: "e2e-runner-shout",
  run: async (payload: { text: string }, { step }) => {
    const loud = await step.do("upper", () => payload.text.toUpperCase());
    return { loud, pid: process.pid };
  },
});

connect({ tasks: [shout], app: "e2e-runner", onStatus: (status) => console.log(`runner ${status.state}`) });
