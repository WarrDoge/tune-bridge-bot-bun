#!/usr/bin/env bun
import { readFileSync, unlinkSync } from "fs";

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

if (!env.APP_NAME) {
  console.error("Error: APP_NAME not found in .env file");
  process.exit(1);
}

try {
  unlinkSync(env.APP_NAME);
  console.log(`✓ Deleted ${env.APP_NAME}`);
} catch (error) {
  console.log("✓ Nothing to clean");
}
