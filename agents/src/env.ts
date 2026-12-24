import { readDotEnv } from "./checkLiveEnv.js";

export function loadDotEnvIntoProcess() {
  for (const [key, value] of Object.entries(readDotEnv())) {
    if (value === undefined || process.env[key] !== undefined) continue;
    process.env[key] = value;
  }
}
