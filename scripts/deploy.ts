#!/usr/bin/env bun
import { $ } from "bun";
import { readFileSync } from "fs";
import { spawnSync } from "child_process";

// Load and parse .env file
function loadEnv() {
  try {
    const envContent = readFileSync(".env", "utf-8");
    const env: Record<string, string> = {};

    for (const line of envContent.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        const [key, ...valueParts] = trimmed.split("=");
        if (key && valueParts.length > 0) {
          let value = valueParts.join("=").trim();
          // Remove surrounding quotes if present
          if ((value.startsWith("'") && value.endsWith("'")) ||
              (value.startsWith('"') && value.endsWith('"'))) {
            value = value.slice(1, -1);
          }
          env[key.trim()] = value;
        }
      }
    }

    return env;
  } catch (error) {
    console.error("Error: .env file not found or cannot be read");
    process.exit(1);
  }
}

const env = loadEnv();

// Parse command
const command = process.argv[2];

function runSSH(args: string[], ignoreError = false) {
  const result = spawnSync("ssh", args, { stdio: ["inherit", "inherit", "ignore"] });
  if (!ignoreError && result.status !== 0) process.exit(result.status || 1);
}

function runSCP(args: string[]) {
  const result = spawnSync("scp", args, { stdio: ["inherit", "pipe", "ignore"] });
  if (result.status !== 0) process.exit(result.status || 1);
}

switch (command) {
  case "stop":
    console.log(`STOP    ${env.SERVER_USER}@${env.SERVER_IP}`);
    runSSH([
      "-o", "IdentitiesOnly=yes",
      "-o", "StrictHostKeyChecking=no",
      "-i", env.SSH_KEY_PATH,
      `${env.SERVER_USER}@${env.SERVER_IP}`,
      `pkill -f ${env.APP_NAME}`
    ], true); // Ignore error if process not found
    console.log("✓");
    break;

  case "copy":
    console.log(`COPY    ${env.APP_NAME} → ${env.SERVER_USER}@${env.SERVER_IP}`);
    runSCP([
      "-o", "IdentitiesOnly=yes",
      "-o", "StrictHostKeyChecking=no",
      "-i", env.SSH_KEY_PATH,
      `./${env.APP_NAME}`,
      ".env",
      `${env.SERVER_USER}@${env.SERVER_IP}:/home/${env.SERVER_USER}/`
    ]);
    console.log("✓");
    break;

  case "start":
    console.log(`START   ${env.SERVER_USER}@${env.SERVER_IP}`);
    runSSH([
      "-o", "IdentitiesOnly=yes",
      "-o", "StrictHostKeyChecking=no",
      "-i", env.SSH_KEY_PATH,
      `${env.SERVER_USER}@${env.SERVER_IP}`,
      `nohup bash -c 'set -a; source .env; set +a; exec ./${env.APP_NAME}' > /dev/null 2>&1 &`
    ]);
    console.log("✓");
    break;

  case "upload":
    await $`bun run stop`;
    await $`bun run copy`;
    await $`bun run start`;
    break;

  default:
    console.error(`Unknown command: ${command}`);
    console.log("Available commands: stop, copy, start, upload");
    process.exit(1);
}
