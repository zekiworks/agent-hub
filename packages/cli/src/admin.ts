// `agent-hub admin create NAME --password-file FILE` and `agent-hub admin status [NAME]` (Can #35625), for the installer:
// the first account of a new Hub, made before the Hub starts. Exit codes of create: 0 made, 3 the Hub has people
// already, 2 a name, password or option that cannot be used, 1 anything else.
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { accounts, AdminInputError, createAdmin } from "@agent-bus/server";

export async function runAdmin(args: string[], defaultDataDir: string): Promise<number> {
  const [action, ...rest] = args;
  let dataDir = defaultDataDir;
  let passwordFile: string | undefined;
  let name: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg === "--data-dir" || (arg === "--password-file" && action === "create")) {
      const value = rest[++i];
      if (!value) throw new AdminInputError(`${arg} needs a value`);
      if (arg === "--data-dir") dataDir = value;
      else passwordFile = value;
    } else if (arg.startsWith("--")) throw new AdminInputError(`Unknown option "${arg}"`);
    else if (name !== undefined) throw new AdminInputError("Give one name");
    else name = arg;
  }
  if (action === "status") {
    const { people, admins, passwords } = accounts(dataDir);
    if (name === undefined) console.log(`people=${people.length} admins=${admins.length} passwords=${passwords.length}`);
    else {
      const [person, admin, password] = [people, admins, passwords].map((ids) => (ids.includes(name) ? "yes" : "no"));
      console.log(`person=${person} admin=${admin} password=${password}`);
    }
    return 0;
  }
  if (action !== "create" || !name || !passwordFile) {
    throw new AdminInputError("Use: agent-hub admin create NAME --password-file FILE, or agent-hub admin status [NAME]");
  }
  if (!(await createAdmin(dataDir, name, readPassword(passwordFile)))) {
    console.error("agent-hub admin create: this Hub already has people, nothing changed. To make one of them an admin: agent-hub role NAME --grant admin");
    return 3;
  }
  console.log(`@${name} is this Hub's administrator. Sign in on the website with this name and password.`);
  return 0;
}

/**
 * The password in `file`, without the newline at its end. A file must be readable by its owner alone, and be ours: one
 * others could read or write is refused, not used. /dev/fd/N may also be a pipe, which only the programs at its ends see.
 */
function readPassword(file: string): string {
  const open = /^\/dev\/fd\/(\d+)$/.exec(file)?.[1];
  let fd: number | undefined;
  try {
    fd = open === undefined ? openSync(file, "r") : Number(open);
    const at = fstatSync(fd);
    if (!(open !== undefined && at.isFIFO())) {
      if (!at.isFile()) throw new Error("it is not a file");
      if (at.uid !== process.getuid!() || (at.mode & 0o077) !== 0) throw new Error("it must be your own file and closed to others (chmod 600)");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)).replace(/\r?\n$/, "");
  } catch (error) {
    throw new AdminInputError(`Cannot take the password from ${file}: ${(error as Error).message}`);
  } finally {
    if (open === undefined && fd !== undefined) closeSync(fd);
  }
}
