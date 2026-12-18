import { appendFile } from "node:fs/promises";
import { run } from "./run.js";

const summaryFile = process.env["GITHUB_STEP_SUMMARY"];

process.exitCode = await run({
  fetch,
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  token: process.env["GITHUB_TOKEN"],
  print: (line) => console.log(line),
  ...(summaryFile === undefined || summaryFile === ""
    ? {}
    : { appendSummary: (text: string) => appendFile(summaryFile, text) }),
});
