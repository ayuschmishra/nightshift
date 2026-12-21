import { answerText, explainTestFailures } from "./failure-analyst.js";
import { repairFailingTests } from "./repair-agent.js";

// Optional: pass a vendor:model string (or set OMEGA_MODEL) to have the Omega failure analyst
// diagnose the failure first and hand its explanation to Tirion.
const model = process.argv[2] ?? process.env.OMEGA_MODEL;

let analysis: string | undefined;
if (model) {
  try {
    analysis = answerText((await explainTestFailures({ model })).content);
    console.log(`Omega analysis:\n${analysis}\n`);
  } catch (error) {
    console.error(`Omega analysis skipped: ${error instanceof Error ? error.message : error}`);
  }
}

const result = repairFailingTests({ analysis });

if (result.status === "nothing_to_fix") {
  console.log("All tests already pass; nothing to repair.");
} else {
  console.log(`Tirion (exit ${result.tirion.exitCode}):\n${result.tirion.answer.trim()}`);
  if (result.tirion.stderr.trim()) console.error(result.tirion.stderr.trim());
  console.log(`\nTests after the repair (exit ${result.after.exitCode}):\n${result.after.output.trim()}`);
  if (result.status === "fixed") {
    console.log("\nRepair verified: the suite passes and no test or agent file was changed.");
  } else {
    console.error(`\nRepair not verified: ${result.reasons.join("; ")}`);
    process.exitCode = 1;
  }
}
