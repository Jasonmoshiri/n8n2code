// Compiles every example into examples/<name>/compiled, the output the README shows.
//   npm run examples
// The runtime/ folder of each output is left out of git (it is a copy of src/runtime).
import { existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = `${root}bin/n8n2code.js`;
for (const name of readdirSync(`${root}examples`)) {
  const dir = `${root}examples/${name}`;
  if (!existsSync(`${dir}/workflow.json`)) continue;
  const args = [cli, "compile", `${dir}/workflow.json`, "-o", `${dir}/compiled`, "--force"];
  if (existsSync(`${dir}/recording.json`)) args.push("--recording", `${dir}/recording.json`);
  console.log(execFileSync(process.execPath, args, { encoding: "utf8" }).split("\n")[1]);
}
