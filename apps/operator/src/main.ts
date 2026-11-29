import { ConfigError, loadOperatorConfig } from "@codemugs/configuration";
import { createPool } from "@codemugs/storage";
import { parseArgs, USAGE } from "./args.js";
import { run } from "./run.js";

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`${parsed.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  let config;
  try {
    config = loadOperatorConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      // Safe to print: the message never contains rejected values.
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const pool = createPool({
    connectionString: config.databaseUrl.reveal(),
    maxConnections: 1,
    connectionTimeoutMs: 15_000,
    onError: () => undefined,
  });
  try {
    const result = await run(pool, parsed.command);
    if (result.ok) {
      for (const line of result.lines) console.log(line);
    } else {
      console.error(`${result.code}: ${result.message}`);
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  // Not the error itself: it could hold a connection string or a message from the database.
  console.error("the operator command failed");
  process.exit(1);
});
