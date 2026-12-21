import { answerText, explainTestFailures } from "./failure-analyst.js";

const model = process.argv[2] ?? process.env.OMEGA_MODEL ?? "openai:gpt-4o-mini";

try {
  const result = await explainTestFailures({ model });
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok}`);
  }
  console.log(`\n${answerText(result.content)}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
