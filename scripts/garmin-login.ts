// One-off: log in to Garmin from your own machine and save the resulting
// tokens as the GARMIN_TOKEN repo secret. Daily runs refresh them, so this is
// only needed again if Garmin stops accepting them.
// Your Garmin password is never stored anywhere.
//
//   npm run garmin-login

import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { login } from "../src/garmin.ts";

function ask(question: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    (rl as any)._writeToOutput = (s: string) => {
      if (s.startsWith(question)) process.stdout.write(question);
    };
  }
  return new Promise((resolve) =>
    rl.question(question, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a.trim());
    }),
  );
}

function hasGh(): boolean {
  try {
    execFileSync("gh", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const email = process.env.GARMIN_EMAIL || (await ask("Garmin email: "));
const password = process.env.GARMIN_PASSWORD || (await ask("Garmin password: ", true));

console.log("Logging in to Garmin…");
const token = JSON.stringify(
  await login(email, password, () => ask("Garmin MFA code (check your email or authenticator app): ")),
);
console.log("✓ Logged in");

if (hasGh()) {
  execFileSync("gh", ["secret", "set", "GARMIN_TOKEN"], { input: token, stdio: ["pipe", "inherit", "inherit"] });
  console.log("✓ Saved as the GARMIN_TOKEN secret on this repo");
  try {
    // Left over from the first version, which no longer works from GitHub
    execFileSync("gh", ["secret", "delete", "GARMIN_OAUTH1"], { stdio: "ignore" });
    console.log("✓ Removed the old GARMIN_OAUTH1 secret");
  } catch {
    // not there, fine
  }
} else {
  console.log("\nGitHub CLI not found. Add this as a repo secret called GARMIN_TOKEN");
  console.log("(Settings → Secrets and variables → Actions → New repository secret):\n");
  console.log(token + "\n");
  console.log("Treat it like a password: it gives access to your Garmin account.");
}
