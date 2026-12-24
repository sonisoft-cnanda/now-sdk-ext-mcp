#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

const help = `Usage: nex-mcp-auth <command>

  add <instance> [--alias NAME] [--type oauth|basic]
                 [--username USER --password-stdin]
  import --from now-sdk|keyring [--dry-run]
  list [--json]
  delete <alias> [--yes]
  backend [--json | --set file|systemd-creds]
  doctor [--json]

Run add in a terminal. OAuth prints a sign-in URL and asks for the code shown afterwards; basic asks for a password.
For a piped basic password, specify --alias, --type basic, --username, and --password-stdin.
Delete removes one alias from the bundled store and requires terminal confirmation or --yes.
Set SN_AUTH_ALIAS in the MCP server environment to select an alias by default.
`;

type LibraryAction = { entry: "runAuthCli" | "runCredstoreCli"; args: string[] };
type Action = LibraryAction | { entry: "doctor"; json: boolean } | { entry: "delete"; alias: string; yes: boolean };

function addAction([instance, ...args]: string[]): Action | undefined {
  if (!instance || !/^(?:https:\/\/)?[a-z\d](?:[a-z\d.-]*[a-z\d])?(?::\d+)?\/?$/i.test(instance)) return;

  const { values, tokens } = parseArgs({
    args,
    options: {
      alias: { type: "string" },
      type: { type: "string" },
      username: { type: "string" },
      "password-stdin": { type: "boolean" },
    },
    tokens: true,
  });
  const names = new Set(tokens.flatMap((token) => token.kind === "option" ? [token.name] : []));
  if (names.size !== tokens.length) return;
  if (values.type !== undefined && values.type !== "oauth" && values.type !== "basic") return;
  if (values.type === "oauth" && (values.username !== undefined || values["password-stdin"])) return;

  return { entry: "runAuthCli", args: ["--add", instance, ...args] };
}

function actionFor([command, ...args]: string[]): Action | undefined {
  switch (command) {
    case "add":
      return addAction(args);
    case "import":
      if (args[0] === "--from" && (args[1] === "now-sdk" || args[1] === "keyring") &&
          (args.length === 2 || (args.length === 3 && args[2] === "--dry-run"))) {
        return { entry: "runCredstoreCli", args: [command, ...args] };
      }
      return;
    case "list":
      if (args.length === 0 || (args.length === 1 && args[0] === "--json")) {
        return { entry: "runCredstoreCli", args: [command, ...args] };
      }
      return;
    case "doctor":
      if (args.length === 0 || (args.length === 1 && args[0] === "--json")) {
        return { entry: "doctor", json: args[0] === "--json" };
      }
      return;
    case "delete": {
      const [alias, confirmation] = args;
      if (!alias?.trim() || /^-|[\x00-\x1f\x7f]/.test(alias) ||
          alias === "all" || alias === "prototype" || alias in Object.prototype) return;
      if (args.length === 1 || (args.length === 2 && confirmation === "--yes")) {
        return { entry: "delete", alias, yes: confirmation === "--yes" };
      }
      return;
    }
    case "backend":
      if (args.length === 0 || (args.length === 1 && args[0] === "--json") ||
          (args.length === 2 && args[0] === "--set" && (args[1] === "file" || args[1] === "systemd-creds"))) {
        return { entry: "runCredstoreCli", args: [command, ...args] };
      }
  }
}

async function confirmDelete(alias: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    process.stderr.write("nex-mcp-auth: delete requires terminal confirmation or --yes.\n");
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const controller = new AbortController();
  prompt.once("SIGINT", () => controller.abort());
  prompt.once("close", () => controller.abort());
  try {
    const answer = await prompt.question(`Remove ${JSON.stringify(alias)} from the bundled credential store? [y/N] `, {
      signal: controller.signal,
    });
    return /^y(?:es)?$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    prompt.close();
  }
}

async function main(args: string[]): Promise<number> {
  if (args.length === 0 || (args.length === 1 && ["help", "--help", "-h"].includes(args[0]))) {
    process.stdout.write(help);
    return 0;
  }

  let action: Action | undefined;
  try {
    action = actionFor(args);
  } catch {
    // Parser errors can quote a value mistakenly passed on the command line.
  }
  if (!action) {
    process.stderr.write("nex-mcp-auth: invalid command or options. Run nex-mcp-auth --help.\n");
    return 2;
  }

  if (action.entry === "doctor") {
    const { runAuthDoctor } = await import("./common/auth-doctor.js");
    return runAuthDoctor(action.json);
  }
  if (action.entry === "delete") {
    if (!action.yes && !await confirmDelete(action.alias)) return 1;
    action = { entry: "runCredstoreCli", args: ["delete", action.alias] };
  }

  const library: Partial<Record<LibraryAction["entry"], (args: string[]) => Promise<number>>> =
    await import("@sonisoft/sn-credstore") as Record<string, unknown>;
  const run = library[action.entry];
  if (typeof run !== "function") {
    process.stderr.write("nex-mcp-auth: the bundled credential store lacks the setup commands. " +
      "Upgrade the MCP package to a release with native credential support.\n");
    return 1;
  }
  // sn-credstore looks for the SDK's keyring module next to the launcher. A global install starts through a symlink
  // in the prefix's bin directory, from which the SDK bundled with this package cannot be found.
  try {
    process.argv[1] = realpathSync(process.argv[1]);
  } catch {
    // Started without the file extension: keep the launcher as it is.
  }
  return run(action.args);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  process.stderr.write("nex-mcp-auth: credential command failed. Check the package installation and credential store settings.\n");
  process.exitCode = 1;
}
