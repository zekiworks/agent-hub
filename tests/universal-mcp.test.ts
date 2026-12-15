import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const homes: string[] = [];

async function agentBus(home: string, ...args: string[]): Promise<string> {
  const { code, output } = await run(home, args);
  if (code !== 0) throw new Error(output);
  return output;
}

/** Runs agent-bus; with `tty`, inside a pseudo-terminal (util-linux `script`) that types `tty` as the answer. */
async function run(home: string, args: string[], tty?: string): Promise<{ code: number; output: string }> {
  const command = [process.execPath, "run", "packages/cli/src/bin.ts", ...args];
  const { GROK_HOME: _, ...env } = process.env;
  const child = Bun.spawn(
    tty === undefined ? command : ["script", "-qec", command.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" "), "/dev/null"],
    { cwd: repo, env: { ...env, HOME: home }, stdin: tty === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" },
  );
  if (tty !== undefined && child.stdin) {
    child.stdin.write(tty);
    child.stdin.end();
  }
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, output: `${stdout}${stderr}` };
}

/** Bun's TOML parser: throws unless the file is valid TOML. */
type GrokConfig = { cli?: { use_leader?: boolean; [key: string]: unknown }; mcp_servers?: Record<string, unknown>; [table: string]: unknown };
const toml = (file: string): GrokConfig => Bun.TOML.parse(readFileSync(file, "utf8")) as GrokConfig;

const PROMPT = "Turn on leader mode in";
const INSTALL_GROK = ["install", "grok", "--url", "http://127.0.0.1:7800"];

function home(): string {
  const value = mkdtempSync(join(tmpdir(), "agent-hub-universal-mcp-"));
  homes.push(value);
  return value;
}

afterEach(() => {
  for (const value of homes.splice(0)) rmSync(value, { recursive: true, force: true });
});

describe("universal MCP adapter configuration", () => {
  test("Qwen reinstall and uninstall keep the person's hooks inside a definition that also holds Agent Hub's", async () => {
    const root = home();
    const settings = join(root, ".qwen", "settings.json");
    const first = { hooks: [{ type: "command", command: "echo first" }] };
    await Bun.write(settings, JSON.stringify({ hooks: { UserPromptSubmit: [first] } }));
    const install = ["install", "qwen", "--url", "http://127.0.0.1:7800"];
    await agentBus(root, ...install);

    // The person adds their own hooks, and a field, to Agent Hub's definition.
    const managedCommand = (hook: { command?: string }): boolean => hook.command?.endsWith(" --managed-by agent-bus") === true;
    const config = JSON.parse(readFileSync(settings, "utf8"));
    const definitions = config.hooks.UserPromptSubmit as Array<{ hooks: Array<{ command?: string }> }>;
    const ours = definitions.find((definition) => definition.hooks.some(managedCommand))!;
    const before = { type: "command", command: "echo mine-before" };
    const after = { type: "command", command: "echo mine-after" };
    Object.assign(ours, { matcher: "*", hooks: [before, ...ours.hooks, after] });
    writeFileSync(settings, JSON.stringify(config, null, 2));
    const mixed = { matcher: "*", hooks: [before, after] };

    await agentBus(root, ...install);
    const reinstalled = JSON.parse(readFileSync(settings, "utf8"));
    const now = reinstalled.hooks.UserPromptSubmit as Array<{ hooks: Array<{ command?: string }> }>;
    expect(now.slice(0, 2)).toEqual([first, mixed]);
    expect(now).toHaveLength(3);
    expect(now[2]!.hooks.filter(managedCommand)).toHaveLength(1);
    const doctor = await run(root, ["doctor", "--url", "http://127.0.0.1:9"]);
    expect(doctor.output).toContain("qwen:");
    expect(doctor.output).not.toContain("Inbox hook missing");

    // Edited again, so uninstall takes out only Agent Hub's entries.
    writeFileSync(settings, JSON.stringify({ ...reinstalled, theme: "dark" }, null, 2));
    await agentBus(root, "uninstall", "qwen");
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ hooks: { UserPromptSubmit: [first, mixed] }, theme: "dark" });
  }, 30_000);

  test("Qwen uninstall removes a settings file created only for Agent Hub", async () => {
    const root = home();
    const settings = join(root, ".qwen", "settings.json");

    await agentBus(root, "install", "qwen", "--url", "http://127.0.0.1:7800");
    expect(existsSync(settings)).toBe(true);
    await agentBus(root, "uninstall", "qwen");

    expect(existsSync(settings)).toBe(false);
  }, 30_000);

  test("Grok reinstall and uninstall restore a config.toml without a final newline byte for byte", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const before = `[models]\ndefault = "dspark"\n\n[mcp_servers.other]\ncommand = "printf"\nargs = ["keep-me"]`;
    await Bun.write(config, before);

    await agentBus(root, "install", "grok", "--url", "http://127.0.0.1:7800");
    const installed = readFileSync(config, "utf8");
    await agentBus(root, "install", "grok", "--url", "http://127.0.0.1:7800");
    expect(readFileSync(config, "utf8")).toBe(installed);
    await agentBus(root, "uninstall", "grok");

    expect(readFileSync(config, "utf8")).toBe(before);
  }, 30_000);

  test("after --build-only with another URL, doctor and the next reinstall go by the URL the harness config launches", async () => {
    const cases: Array<[string, string, string]> = [
      ["qwen", join(".qwen", "settings.json"), `{\n  "theme": "dark"\n}\n`],
      ["grok", join(".grok", "config.toml"), `[models]\ndefault = "dspark"\n`],
    ];
    for (const [harness, relative, before] of cases) {
      const root = home();
      const config = join(root, relative);
      const adapter = join(root, ".agent-hub", "adapters", harness);
      await Bun.write(config, before);
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--leader"] : []));
      const installed = readFileSync(config, "utf8");
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7801", "--build-only", ...(harness === "grok" ? ["--no-leader"] : []));
      expect(JSON.parse(readFileSync(join(adapter, "config.json"), "utf8")).busUrl).toBe("http://127.0.0.1:7801");
      // Doctor and the next reinstall go by the URL the harness launches the server with, not the bundle's.
      const doctor = await run(root, ["doctor", "--url", "http://127.0.0.1:9"]);
      expect(doctor.output).toContain(`${harness}: ${adapter} → http://127.0.0.1:7800`);
      await agentBus(root, "install", harness);
      expect(readFileSync(config, "utf8")).toBe(installed);
      expect(JSON.parse(readFileSync(join(adapter, "config.json"), "utf8")).busUrl).toBe("http://127.0.0.1:7800");
      await agentBus(root, "uninstall", harness);
      expect(readFileSync(config, "utf8")).toBe(before);
    }
  }, 60_000);

  test("a first install killed after the config edit, before the swap, is rolled back by the next install or uninstall", async () => {
    const cases: Array<[string, string, string]> = [
      ["qwen", join(".qwen", "settings.json"), `{\n\t"theme":   "dark"\n}\n`],
      ["grok", join(".grok", "config.toml"), `[cli]\n# off on purpose\nuse_leader = false\n`],
    ];
    for (const [harness, relative, before] of cases) {
      for (const next of ["install", "uninstall"]) {
        const root = home();
        const config = join(root, relative);
        const adapters = join(root, ".agent-hub", "adapters");
        const adapter = join(adapters, harness);
        await Bun.write(config, before);
        const install = ["install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--leader"] : [])];
        await agentBus(root, ...install);
        expect(readFileSync(config, "utf8")).not.toBe(before);
        // The state the install was in when killed: config edited, new adapter (with its snapshot) still staged in
        // the marked transaction folder, beside the config's bytes from before; no adapter in place yet.
        const tx = join(adapters, `${harness}.agent-hub-tx-Zz9Yy8`);
        mkdirSync(tx);
        writeFileSync(join(tx, ".agent-hub-tx"), "2147483646");
        renameSync(adapter, join(tx, "new"));
        writeFileSync(join(tx, "settings-before.json"), JSON.stringify({ file: config, existed: true, bytes: Buffer.from(before).toString("base64") }));

        if (next === "install") {
          await agentBus(root, ...install);
          expect(readdirSync(adapters)).toEqual([harness]);
          expect(readFileSync(config, "utf8")).toContain("agent-hub");
        }
        await agentBus(root, "uninstall", harness);
        expect(readFileSync(config, "utf8")).toBe(before);
        expect(existsSync(adapters) ? readdirSync(adapters) : []).toEqual([]);
      }
    }
  }, 60_000);

  test("a config write killed before its rename, or a recovery killed midway, leaves the config whole and is cleaned up", async () => {
    const cases: Array<[string, string, string]> = [
      ["qwen", join(".qwen", "settings.json"), `{\n\t"theme":   "dark"\n}\n`],
      ["grok", join(".grok", "config.toml"), `[cli]\n# off on purpose\nuse_leader = false\n`],
    ];
    for (const [harness, relative, before] of cases) {
      for (const killed of ["publishing", "recovering"]) {
        for (const next of ["install", "uninstall"]) {
          const root = home();
          const config = join(root, relative);
          const adapters = join(root, ".agent-hub", "adapters");
          await Bun.write(config, before);
          const install = ["install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--leader"] : [])];
          await agentBus(root, ...install);
          const installed = readFileSync(config, "utf8");
          // The install was killed with its new adapter staged and the config's earlier bytes kept. Publishing: the
          // new config was in its temporary file, not yet renamed over the config. Recovering: a later run had put
          // the earlier bytes back, then was killed (with its own temporary file) before removing the folder.
          const tx = join(adapters, `${harness}.agent-hub-tx-Qq1Ww2`);
          mkdirSync(tx);
          writeFileSync(join(tx, ".agent-hub-tx"), "2147483646");
          renameSync(join(adapters, harness), join(tx, "new"));
          writeFileSync(join(tx, "settings-before.json"), JSON.stringify({ file: config, existed: true, bytes: Buffer.from(before).toString("base64") }));
          writeFileSync(config, before);
          // Each run lists its temporary file in the folder's journal before making it.
          const temp = `${config}.agent-hub-tmp-${killed === "publishing" ? "2147483646" : "2147483645"}-a1b2`;
          writeFileSync(temp, killed === "publishing" ? installed : before);
          writeFileSync(join(tx, "temps"), `${temp}\n`);

          if (next === "install") await agentBus(root, ...install);
          await agentBus(root, "uninstall", harness);
          expect(readFileSync(config, "utf8")).toBe(before);
          expect(readdirSync(join(config, ".."))).toEqual([relative.split("/").pop()!]);
          expect(existsSync(adapters) ? readdirSync(adapters) : []).toEqual([]);
        }
      }
    }
  }, 120_000);

  test("Grok: a CRLF config.toml keeps its line endings through install, reinstall and uninstall", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const before = `[models]\r\ndefault = "dspark"\r\n\r\n[cli]\r\n# mine\r\nuse_leader = false\r\n`;
    await Bun.write(config, before);
    await agentBus(root, ...INSTALL_GROK, "--leader");
    const installed = readFileSync(config, "utf8");
    expect(installed).not.toMatch(/(^|[^\r])\n/);
    expect(toml(config).cli?.use_leader).toBe(true);
    expect(toml(config).mcp_servers?.["agent-hub"]).toBeDefined();
    await agentBus(root, ...INSTALL_GROK, "--leader");
    expect(readFileSync(config, "utf8")).toBe(installed);
    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(before);
  }, 30_000);

  test("Grok: a CRLF block whose end marker the person deleted is theirs, so uninstall keeps the adapter the config still runs", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const adapter = join(root, ".agent-hub", "adapters", "grok");
    await Bun.write(config, `[models]\r\ndefault = "dspark"\r\n`);
    // A block whose end marker the person deleted is not Agent Hub's any more: the config still runs the adapter,
    // so the adapter is kept, and uninstall says why.
    await agentBus(root, ...INSTALL_GROK, "--no-leader");
    const broken = readFileSync(config, "utf8").replace("# agent-bus:grok end\r\n", "");
    writeFileSync(config, broken);
    const { code, output } = await run(root, ["uninstall", "grok"]);
    expect(code).not.toBe(0);
    expect(output).toContain(`${config} still runs ${join(adapter, "server.mjs")}`);
    expect(readFileSync(config, "utf8")).toBe(broken);
    expect(existsSync(join(adapter, "server.mjs"))).toBe(true);
  }, 30_000);

  test("Grok: Agent Hub's block and leader line saved CRLF in a mixed-ending config.toml are still found, reinstalled and removed", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    await Bun.write(config, `[models]\r\ndefault = "dspark"\n\n[cli]\r\nuse_leader = false\n`);

    // Only Agent Hub's block (and its leader line) saved with CRLF, the rest as it was: still found, reinstalled, removed.
    await agentBus(root, ...INSTALL_GROK, "--leader");
    const text = readFileSync(config, "utf8");
    const mixed = text.replace(/# agent-bus:grok begin\n[\s\S]*# agent-bus:grok end\n/, (block) => block.replaceAll("\n", "\r\n"))
      .replace("use_leader = true # agent-bus:grok leader\n", "use_leader = true # agent-bus:grok leader\r\n");
    expect(mixed).not.toBe(text);
    writeFileSync(config, mixed);
    const reinstall = await run(root, [...INSTALL_GROK, "--leader"]);
    expect(reinstall.code).toBe(0);
    expect(toml(config).mcp_servers?.["agent-hub"]).toBeDefined();
    writeFileSync(config, readFileSync(config, "utf8").replace(/# agent-bus:grok begin\n[\s\S]*# agent-bus:grok end\n/, (block) => block.replaceAll("\n", "\r\n")));
    await agentBus(root, "uninstall", "grok");
    const after = readFileSync(config, "utf8");
    expect(after).not.toContain("agent-hub");
    expect(after).not.toContain("agent-bus:grok");
    expect(toml(config)).toEqual({ models: { default: "dspark" }, cli: { use_leader: false } });
  }, 30_000);

  test("doctor counts only the entries that run the adapter it checks, not another installation's", async () => {
    for (const [harness, relative] of [["qwen", join(".qwen", "settings.json")], ["grok", join(".grok", "config.toml")]] as const) {
      const root = home();
      const config = join(root, relative);
      const leader = harness === "grok" ? ["--no-leader"] : [];
      // The config runs an adapter at a custom --dir; the default folder holds one only built (not registered).
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", "--dir", join(root, "custom"), ...leader);
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", "--build-only");
      const doctor = await run(root, ["doctor", "--url", "http://127.0.0.1:9"]);
      expect(doctor.output).toContain(`MCP entry missing from ${config}`);
      if (harness === "qwen") expect(doctor.output).toContain(`Inbox hook missing from ${config}`);
      else expect(doctor.output).not.toContain("leader mode");
    }
  }, 60_000);

  test("Grok: in a config.toml turned CRLF, uninstall of a copied adapter changes nothing and of the real one removes it", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const adapter = join(root, ".agent-hub", "adapters", "grok");
    const copy = join(root, "copy-of-adapter");
    await Bun.write(config, `[models]\ndefault = "dspark"\n\n[cli]\n# mine\nuse_leader = false\n`);
    await agentBus(root, ...INSTALL_GROK, "--leader");
    cpSync(adapter, copy, { recursive: true });
    // An editor on Windows saves it with CRLF.
    const crlf = readFileSync(config, "utf8").replaceAll("\n", "\r\n");
    writeFileSync(config, crlf);

    await agentBus(root, "uninstall", "grok", "--dir", copy);
    expect(readFileSync(config, "utf8")).toBe(crlf);

    await agentBus(root, "uninstall", "grok");
    const after = readFileSync(config, "utf8");
    expect(after).not.toContain("agent-hub");
    expect(after).not.toMatch(/(^|[^\r])\n/);
    expect(toml(config)).toEqual({ models: { default: "dspark" }, cli: { use_leader: false } });
    expect(after).toContain("# mine\r\nuse_leader = false\r\n");
  }, 30_000);

  test("Grok: with no Agent Hub block, a copied adapter's snapshot does not take back the real install's leader line", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const adapter = join(root, ".agent-hub", "adapters", "grok");
    const copy = join(root, "copy-of-adapter");
    await Bun.write(config, `[cli]\nuse_leader = false\n`);
    await agentBus(root, ...INSTALL_GROK, "--leader");
    cpSync(adapter, copy, { recursive: true });
    // The person replaced the block with a server of their own; the installer's leader line is still there.
    const server = `[mcp_servers.agent-hub]\ncommand = "/home/YOU/.bun/bin/bun"\nargs = ["server.ts"]\n`;
    writeFileSync(config, readFileSync(config, "utf8").replace(/# agent-bus:grok begin\n[\s\S]*# agent-bus:grok end\n/, server));
    const edited = readFileSync(config, "utf8");

    await agentBus(root, "uninstall", "grok", "--dir", copy);
    expect(readFileSync(config, "utf8")).toBe(edited);
    expect(toml(config).cli?.use_leader).toBe(true);

    await agentBus(root, "uninstall", "grok");
    expect(toml(config).cli?.use_leader).toBe(false);
    expect(readFileSync(config, "utf8")).toContain(server);
  }, 30_000);

  test("uninstall --dir of a copy of the adapter folder leaves the installation the config runs alone", async () => {
    for (const [harness, relative] of [["qwen", join(".qwen", "settings.json")], ["grok", join(".grok", "config.toml")]] as const) {
      // No config before the install: the snapshot says so, and the copy carries that same snapshot.
      const root = home();
      const config = join(root, relative);
      const adapter = join(root, ".agent-hub", "adapters", harness);
      const copy = join(root, "copy-of-adapter");
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--no-leader"] : []));
      const installed = readFileSync(config, "utf8");
      cpSync(adapter, copy, { recursive: true });

      await agentBus(root, "uninstall", harness, "--dir", copy);
      expect(readFileSync(config, "utf8")).toBe(installed);
      expect(existsSync(join(adapter, "server.mjs"))).toBe(true);
      expect(existsSync(copy)).toBe(false);

      await agentBus(root, "uninstall", harness);
      expect(existsSync(config)).toBe(false);
    }
  }, 60_000);

  test("recovery is not blocked by an unreadable record of earlier bytes, or by a config that became a link to nothing", async () => {
    for (const harness of ["qwen", "grok"]) {
      const relative = harness === "qwen" ? join(".qwen", "settings.json") : join(".grok", "config.toml");
      for (const broken of ["record", "link"]) {
        const root = home();
        const config = join(root, relative);
        const adapters = join(root, ".agent-hub", "adapters");
        const before = harness === "qwen" ? `{ "theme": "dark" }\n` : `[models]\ndefault = "dspark"\n`;
        await Bun.write(config, before);
        await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--no-leader"] : []));
        const tx = join(adapters, `${harness}.agent-hub-tx-Tt5Yy6`);
        mkdirSync(tx);
        writeFileSync(join(tx, ".agent-hub-tx"), "2147483646");
        renameSync(join(adapters, harness), join(tx, "new"));
        if (broken === "record") {
          writeFileSync(join(tx, "settings-before.json"), `{ "file": ${JSON.stringify(config)}, "exi`);
        } else {
          writeFileSync(join(tx, "settings-before.json"), JSON.stringify({ file: config, existed: true, bytes: Buffer.from(before).toString("base64") }));
          rmSync(config);
          symlinkSync(join(root, "gone"), config);
        }
        const { code, output } = await run(root, ["uninstall", harness]);
        expect(output).not.toContain("Unexpected");
        expect(code).toBe(0);
        if (broken === "record") expect(existsSync(tx)).toBe(false);
        else expect(readdirSync(tx)).toEqual(["settings-before.json"]);
      }
    }
  }, 60_000);

  test("an install whose config write fails takes back nothing it did not do, and reports that failure", async () => {
    if (process.getuid?.() === 0) return; // root ignores the read-only folder this uses to make the write fail
    for (const [harness, relative, before] of [
      ["qwen", join(".qwen", "settings.json"), `{\n  "theme": "dark"\n}\n`],
      ["grok", join(".grok", "config.toml"), `[models]\ndefault = "dspark"\n`],
    ] as const) {
      const root = home();
      const config = join(root, relative);
      const adapters = join(root, ".agent-hub", "adapters");
      await Bun.write(config, before);
      const install = ["install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--no-leader"] : [])];
      await agentBus(root, ...install);
      const installed = readFileSync(config, "utf8");
      // Once built, the config's folder turns read-only: the new config cannot be renamed into place.
      const preload = join(root, "fail-config.ts");
      await Bun.write(preload, [
        `import { chmodSync } from "node:fs";`,
        `const build = Bun.build;`,
        `(Bun as { build: unknown }).build = async (options: Parameters<typeof build>[0]) => {`,
        `  const result = await build(options);`,
        `  chmodSync(${JSON.stringify(join(config, ".."))}, 0o555);`,
        `  return result;`,
        `};`,
      ].join("\n"));
      const child = Bun.spawn([process.execPath, "run", "--preload", preload, "packages/cli/src/bin.ts", ...install.slice(0, 2), "--url", "http://127.0.0.1:7801", ...install.slice(4)], {
        cwd: repo,
        env: { ...process.env, HOME: root },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      chmodSync(join(config, ".."), 0o755);
      expect(code).not.toBe(0);
      expect(stderr).toContain("EACCES");
      expect(readFileSync(config, "utf8")).toBe(installed);
      expect(readdirSync(adapters)).toEqual([harness]);
      expect(JSON.parse(readFileSync(join(adapters, harness, "config.json"), "utf8")).busUrl).toBe("http://127.0.0.1:7800");
    }
  }, 60_000);

  test("a harness config that is a link is written through: its target changes, the link stays", async () => {
    for (const [harness, relative, before] of [
      ["qwen", join(".qwen", "settings.json"), `{\n  "theme": "dark"\n}\n`],
      ["grok", join(".grok", "config.toml"), `[models]\ndefault = "dspark"\n`],
    ] as const) {
      const root = home();
      const config = join(root, relative);
      const real = join(root, "dotfiles", relative.split("/").pop()!);
      await Bun.write(real, before);
      chmodSync(real, 0o600);
      mkdirSync(join(config, ".."), { recursive: true });
      symlinkSync(real, config);
      const install = ["install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--leader"] : [])];
      await agentBus(root, ...install);
      expect(lstatSync(config).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, "utf8")).toContain("agent-hub");
      expect((statSync(real).mode & 0o777).toString(8)).toBe("600");
      await agentBus(root, "uninstall", harness);
      expect(lstatSync(config).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, "utf8")).toBe(before);

      // A link to nothing: refused, nothing written.
      rmSync(real);
      const { code, output } = await run(root, install);
      expect(code).not.toBe(0);
      expect(output).toContain(`${config} is a link to a missing file; nothing was changed`);
      expect(existsSync(real)).toBe(false);
      expect(lstatSync(config).isSymbolicLink()).toBe(true);
    }
  }, 60_000);

  test("folders beside the adapter that Agent Hub did not make survive install, reinstall and --build-only", async () => {
    for (const harness of ["qwen", "grok"]) {
      const root = home();
      const adapters = join(root, ".agent-hub", "adapters");
      const adapter = join(adapters, harness);
      const theirs = [`${harness}.staging`, `${harness}.old`, `${harness}.agent-hub-tx-mine`];
      for (const folder of theirs) {
        mkdirSync(join(adapters, folder), { recursive: true });
        writeFileSync(join(adapters, folder, "keep.txt"), folder);
      }
      const leader = harness === "grok" ? ["--no-leader"] : [];
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", ...leader);
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", ...leader);
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", "--build-only");
      expect(readdirSync(adapters).sort()).toEqual([harness, ...theirs].sort());
      for (const folder of theirs) expect(readFileSync(join(adapters, folder, "keep.txt"), "utf8")).toBe(folder);
      expect(existsSync(join(adapter, "server.mjs"))).toBe(true);

      // An install interrupted mid-swap: its marked folder holds the working adapter. The next run puts it back
      // (its snapshot with it) and clears only that folder.
      const snapshot = existsSync(join(adapter, "config-snapshot.json")) ? readFileSync(join(adapter, "config-snapshot.json"), "utf8") : undefined;
      const tx = join(adapters, `${harness}.agent-hub-tx-Ab12Cd`);
      mkdirSync(tx);
      writeFileSync(join(tx, ".agent-hub-tx"), "2147483646");
      renameSync(adapter, join(tx, "previous"));
      await agentBus(root, "install", harness, "--url", "http://127.0.0.1:7800", "--build-only");
      expect(readdirSync(adapters).sort()).toEqual([harness, ...theirs].sort());
      if (snapshot !== undefined) expect(JSON.parse(readFileSync(join(adapter, "config-snapshot.json"), "utf8"))).toEqual(JSON.parse(snapshot));
    }
  }, 60_000);

  test("Qwen refuses a settings.json that is valid JSON but not an object, and doctor says so", async () => {
    for (const before of ["null\n", "[]\n", "\"x\"\n", "3\n"]) {
      const root = home();
      const settings = join(root, ".qwen", "settings.json");
      await Bun.write(settings, before);
      const { code, output } = await run(root, ["install", "qwen", "--url", "http://127.0.0.1:7800"]);
      expect(code).not.toBe(0);
      expect(output).toContain(`Could not parse ${settings} (expected a JSON object); nothing was changed`);
      expect(readFileSync(settings, "utf8")).toBe(before);
      expect(existsSync(join(root, ".agent-hub", "adapters"))).toBe(false);
    }
    const root = home();
    const settings = join(root, ".qwen", "settings.json");
    await agentBus(root, "install", "qwen", "--url", "http://127.0.0.1:7800");
    await Bun.write(settings, "[]\n");
    const doctor = await run(root, ["doctor", "--url", "http://127.0.0.1:9"]);
    expect(doctor.output).toContain(`Could not parse ${settings} (expected a JSON object)`);
    expect(doctor.output).not.toContain("MCP entry missing");
  }, 30_000);

  test("a 0600 harness config stays 0600, its snapshot is 0600 and the adapter folder 0700, under umask 022", async () => {
    const mode = (file: string): string => (statSync(file).mode & 0o777).toString(8);
    const previous = process.umask(0o022);
    try {
      const cases: Array<[string, string, string]> = [
        ["qwen", join(".qwen", "settings.json"), `{\n  "mcpServers": { "other": { "command": "x", "env": { "TOKEN": "secret" } } }\n}\n`],
        ["grok", join(".grok", "config.toml"), `[mcp_servers.other]\ncommand = "x"\nenv = { TOKEN = "secret" }\n`],
      ];
      for (const [harness, relative, before] of cases) {
        for (const edited of [false, true]) {
          const root = home();
          const config = join(root, relative);
          const snapshot = join(root, ".agent-hub", "adapters", harness, "config-snapshot.json");
          mkdirSync(join(config, ".."), { recursive: true });
          writeFileSync(config, before);
          chmodSync(config, 0o600);
          const install = ["install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--no-leader"] : [])];

          await agentBus(root, ...install);
          expect(mode(config)).toBe("600");
          expect(mode(snapshot)).toBe("600");
          expect(mode(join(snapshot, ".."))).toBe("700");
          // A snapshot left readable by an earlier install is private again after a reinstall.
          chmodSync(snapshot, 0o644);
          await agentBus(root, ...install);
          expect(mode(snapshot)).toBe("600");
          expect(mode(join(snapshot, ".."))).toBe("700");
          expect(mode(config)).toBe("600");

          if (edited) writeFileSync(config, harness === "grok" ? `${readFileSync(config, "utf8")}[ui]\ntheme = "dark"\n` : readFileSync(config, "utf8").replace('"other"', '"another"'));
          await agentBus(root, "uninstall", harness);
          expect(mode(config)).toBe("600");
          if (!edited) expect(readFileSync(config, "utf8")).toBe(before);
        }
      }
    } finally {
      process.umask(previous);
    }
  }, 60_000);

  test("Grok leader mode: yes on a terminal adds [cli] to the owned block; uninstall restores the file byte for byte", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const before = `[models]\ndefault = "dspark"\n`;
    await Bun.write(config, before);

    const { code, output } = await run(root, INSTALL_GROK, "y\n");
    expect(code).toBe(0);
    expect(output).toContain("Grok wakes for Agent Hub messages only in leader mode, and it is off.");
    expect(output).toContain("one Grok process, the leader, owns every Grok session on this machine");
    expect(output).toContain(`${PROMPT} ${config}? [y/N]`);
    expect(output).toContain("Grok leader mode is on");
    const parsed = toml(config);
    expect(parsed.cli?.use_leader).toBe(true);
    expect(parsed.mcp_servers?.["agent-hub"]).toBeDefined();
    const installed = readFileSync(config, "utf8");
    // Reinstalling keeps the leader mode the person turned on, without asking again.
    const again = await agentBus(root, ...INSTALL_GROK, "--no-leader");
    expect(again).not.toContain(PROMPT);
    expect(readFileSync(config, "utf8")).toBe(installed);

    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(before);
  }, 30_000);

  test("Grok leader mode: yes with an existing [cli] sets it there; uninstall after an edit reverts only that", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    await Bun.write(config, `[cli]\ntheme = "light"\n\n[models]\ndefault = "dspark"\n`);

    const { code, output } = await run(root, INSTALL_GROK, "yes\n");
    expect(code).toBe(0);
    expect(output).toContain(PROMPT);
    expect(toml(config).cli).toEqual({ theme: "light", use_leader: true });
    expect(readFileSync(config, "utf8").match(/^\[cli\]/gm)).toHaveLength(1);

    await Bun.write(config, `${readFileSync(config, "utf8")}\n[ui]\ntheme = "dark"\n`);
    await agentBus(root, "uninstall", "grok");
    const after = readFileSync(config, "utf8");
    expect(after).toBe(`[cli]\ntheme = "light"\n\n[models]\ndefault = "dspark"\n\n[ui]\ntheme = "dark"\n`);
    expect(toml(config).cli).toEqual({ theme: "light" });
  }, 30_000);

  test("Grok leader mode: --leader without a terminal replaces use_leader = false; uninstall after an edit puts it back", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    await Bun.write(config, `[cli]\nuse_leader = false\n`);

    const output = await agentBus(root, ...INSTALL_GROK, "--leader");
    expect(output).not.toContain(PROMPT);
    expect(toml(config).cli?.use_leader).toBe(true);
    await Bun.write(config, `${readFileSync(config, "utf8")}\n[ui]\ntheme = "dark"\n`);
    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(`[cli]\nuse_leader = false\n\n[ui]\ntheme = "dark"\n`);
    expect(toml(config).cli?.use_leader).toBe(false);

    // Root dotted cli keys: the setting joins them, never a second [cli] table.
    await Bun.write(config, `cli.theme = "light"\n\n[models]\ndefault = "dspark"\n`);
    await agentBus(root, ...INSTALL_GROK, "--leader");
    expect(toml(config).cli).toEqual({ theme: "light", use_leader: true });
  }, 30_000);

  test("Grok leader mode: a [cli] table inside the block (installs before 27 Nov) keeps the person's keys", async () => {
    const before = `[models]\ndefault = "dspark"\n`;
    const legacy = (text: string, cli: string): string => text.replace("# agent-bus:grok end", `[cli]\n${cli}# agent-bus:grok end`);
    for (const operation of ["untouched", "reinstall", "uninstall"]) {
      const root = home();
      const config = join(root, ".grok", "config.toml");
      const snapshotFile = join(root, ".agent-hub", "adapters", "grok", "config-snapshot.json");
      await Bun.write(config, before);
      await agentBus(root, ...INSTALL_GROK, "--no-leader");
      // What the earlier install wrote: leader mode on, in the block.
      const old = legacy(readFileSync(config, "utf8"), "use_leader = true\n");
      await Bun.write(snapshotFile, JSON.stringify({ ...JSON.parse(readFileSync(snapshotFile, "utf8")), installed: old, leader: {} }));
      await Bun.write(config, operation === "untouched" ? old : old.replace("use_leader = true\n", 'use_leader = false\ntheme = "light"\n'));

      if (operation === "untouched") {
        // Still on, now in a [cli] table of the person's config; uninstall restores the file from before.
        await agentBus(root, ...INSTALL_GROK, "--no-leader");
        const installed = readFileSync(config, "utf8");
        expect(toml(config).cli?.use_leader).toBe(true);
        expect(installed.slice(installed.indexOf("# agent-bus:grok begin"))).not.toContain("[cli]");
        await agentBus(root, "uninstall", "grok");
        expect(readFileSync(config, "utf8")).toBe(before);
        continue;
      }
      if (operation === "reinstall") {
        await agentBus(root, ...INSTALL_GROK, "--no-leader");
        expect(toml(config).cli).toEqual({ use_leader: false, theme: "light" });
        expect(readFileSync(config, "utf8").match(/^\[cli\]/gm)).toHaveLength(1);
      }
      await agentBus(root, "uninstall", "grok");
      expect(readFileSync(config, "utf8")).toBe(`${before}\n[cli]\nuse_leader = false\ntheme = "light"\n`);
      expect(toml(config).cli).toEqual({ use_leader: false, theme: "light" });
    }
  }, 60_000);

  test("Grok leader mode: quoted cli and use_leader keys are found, not duplicated", async () => {
    const inputs: Array<[string, string]> = [
      [`[cli]\n"use_leader" = false\n`, `"use_leader" = false`],
      [`[cli]\n'use_leader' = false\n`, `'use_leader' = false`],
      [`["cli"]\nuse_leader = false\n`, `use_leader = false`],
      [`"cli".use_leader = false\n\n[models]\ndefault = "dspark"\n`, `"cli".use_leader = false`],
      [`cli.'use_leader' = false\n\n[models]\ndefault = "dspark"\n`, `cli.'use_leader' = false`],
      [`'cli'."use_leader" = false\n\n[models]\ndefault = "dspark"\n`, `'cli'."use_leader" = false`],
    ];
    for (const [before, line] of inputs) {
      const root = home();
      const config = join(root, ".grok", "config.toml");
      await Bun.write(config, before);
      await agentBus(root, ...INSTALL_GROK, "--leader");
      expect(toml(config).cli?.use_leader).toBe(true);
      const installed = readFileSync(config, "utf8");
      const again = await agentBus(root, ...INSTALL_GROK, "--leader");
      expect(again).toContain("already on");
      expect(readFileSync(config, "utf8")).toBe(installed);
      await agentBus(root, "uninstall", "grok");
      expect(readFileSync(config, "utf8")).toBe(before);

      // Through an edit: reinstall keeps the setting, uninstall puts the person's quoted line back.
      await agentBus(root, ...INSTALL_GROK, "--leader");
      await Bun.write(config, `${readFileSync(config, "utf8")}[ui]\ntheme = "dark"\n`);
      await agentBus(root, ...INSTALL_GROK, "--no-leader");
      expect(toml(config).cli?.use_leader).toBe(true);
      await agentBus(root, "uninstall", "grok");
      expect(readFileSync(config, "utf8").split("\n")).toContain(line);
      expect(toml(config).cli?.use_leader).toBe(false);
      expect(toml(config).ui).toEqual({ theme: "dark" });
    }
  }, 120_000);

  test("Grok: a config.toml Bun cannot parse, before or after the change, is refused and left unchanged", async () => {
    // An inline mcp_servers table cannot take the [mcp_servers.agent-hub] block: refused, nothing changed.
    const inline = home();
    const inlineConfig = join(inline, ".grok", "config.toml");
    const inlineBefore = `mcp_servers = { other = { command = "mine" } }\n`;
    await Bun.write(inlineConfig, inlineBefore);
    const refused = await run(inline, [...INSTALL_GROK, "--leader"]);
    expect(refused.code).not.toBe(0);
    expect(readFileSync(inlineConfig, "utf8")).toBe(inlineBefore);
    expect(existsSync(join(inline, ".agent-hub", "adapters", "grok"))).toBe(false);

    // Another agent-hub server, as a key of [mcp_servers]: not Agent Hub's, so not replaced.
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const theirs = `[mcp_servers]\n"agent-hub" = { command = "mine" }\n`;
    await Bun.write(config, theirs);
    const conflict = await run(root, [...INSTALL_GROK, "--leader"]);
    expect(conflict.code).not.toBe(0);
    expect(conflict.output).toContain("already has an agent-hub MCP server not written by Agent Hub");
    expect(readFileSync(config, "utf8")).toBe(theirs);

    // A broken line inside Agent Hub's own block: the file as it is fails to parse, so reinstall changes nothing.
    await Bun.write(config, `[models]\ndefault = "a"\n`);
    await agentBus(root, ...INSTALL_GROK, "--no-leader");
    const broken = readFileSync(config, "utf8").replace("# agent-bus:grok end", "broken =\n# agent-bus:grok end");
    await Bun.write(config, broken);
    const again = await run(root, [...INSTALL_GROK, "--leader"]);
    expect(again.code).not.toBe(0);
    expect(again.output).toContain(`Bun could not parse ${config} (`);
    expect(readFileSync(config, "utf8")).toBe(broken);
    // doctor reports only that Bun could not parse it, not a leader-mode verdict it cannot know.
    const doctor = await run(root, ["doctor", "--url", "http://127.0.0.1:9"]);
    expect(doctor.output).toContain(`Bun could not parse ${config}`);
    expect(doctor.output).not.toContain("leader mode");
  }, 30_000);

  test("Grok: an [mcp_servers.agent-hub] block added by hand, without the markers, is the person's", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const before = `[mcp_servers.agent-hub]\ncommand = "/home/YOU/.bun/bin/bun"\nargs = ["/home/YOU/agent-hub/packages/universal-mcp/src/server.ts", "--harness", "grok", "--url", "http://127.0.0.1:7800"]\n`;
    await Bun.write(config, before);
    const install = await run(root, [...INSTALL_GROK, "--leader"]);
    expect(install.code).not.toBe(0);
    expect(install.output).toContain("already has an agent-hub MCP server not written by Agent Hub");
    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(before);
    // Also when it ends in a blank line: nothing of Agent Hub's there, so not a byte changes.
    await Bun.write(config, `${before}\n`);
    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(`${before}\n`);
  }, 30_000);

  test("Grok uninstall leaves a config with nothing of Agent Hub's byte for byte, blank last line included", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const before = `[models]\ndefault = "a"\n\n`;
    await Bun.write(config, before);
    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(before);

    // Installed, then the person took the block out themselves.
    await agentBus(root, ...INSTALL_GROK, "--no-leader");
    await Bun.write(config, before);
    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(before);
  }, 30_000);

  test("Grok uninstall takes back its leader line even when the block was replaced by a hand-written server", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    await Bun.write(config, `[models]\ndefault = "a"\n`);
    await agentBus(root, ...INSTALL_GROK, "--leader");
    const server = `[mcp_servers.agent-hub]\ncommand = "/home/YOU/.bun/bin/bun"\nargs = ["server.ts"]\n`;
    await Bun.write(config, readFileSync(config, "utf8").replace(/# agent-bus:grok begin\n[\s\S]*# agent-bus:grok end\n/, server));
    expect(toml(config).cli?.use_leader).toBe(true);

    await agentBus(root, "uninstall", "grok");
    expect(toml(config)).toEqual({ models: { default: "a" }, mcp_servers: { "agent-hub": { command: "/home/YOU/.bun/bin/bun", args: ["server.ts"] } } });
    expect(readFileSync(config, "utf8")).toContain(server);
  }, 30_000);

  test("Grok leader mode: --leader with an inline cli table fails, changes nothing, and gives the line to write", async () => {
    // Inline tables the suggestion tests elsewhere do not cover: a date stays a date, and a nested inline table keeps
    // its own use_leader.
    const inputs: Array<[string, string]> = [
      [`cli = { since = 1979-05-27, use_leader = false }`, `cli = { since = 1979-05-27, use_leader = true }`],
      [`cli = { ui = { use_leader = false } }`, `cli = { use_leader = true, ui = { use_leader = false } }`],
    ];
    for (const [line, fixed] of inputs) {
      const root = home();
      const config = join(root, ".grok", "config.toml");
      const before = `${line}\n\n[models]\ndefault = "dspark"\n`;
      await Bun.write(config, before);
      const leader = await run(root, [...INSTALL_GROK, "--leader"]);
      expect(leader.output).toContain(`change that line to \`${fixed}\``);
      expect(readFileSync(config, "utf8")).toBe(before);
      expect(toml(config).cli?.use_leader).not.toBe(true);
      expect(existsSync(join(root, ".agent-hub", "adapters", "grok"))).toBe(false);

      // Leaving leader mode alone works; the suggested line is valid TOML that turns it on.
      await agentBus(root, ...INSTALL_GROK, "--no-leader");
      expect(toml(config).cli?.use_leader).not.toBe(true);
      const cliBefore = toml(config).cli;
      await Bun.write(config, readFileSync(config, "utf8").replace(line, fixed));
      expect(toml(config).cli).toEqual({ ...cliBefore, use_leader: true });
      expect(await agentBus(root, ...INSTALL_GROK, "--leader")).toContain("already on");
    }

    // No line that sets only cli.use_leader (use_leader is itself a table here): the key to set, not a line.
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const before = `cli = { use_leader.x = 1 }\n`;
    await Bun.write(config, before);
    const leader = await run(root, [...INSTALL_GROK, "--leader"]);
    expect(leader.code).not.toBe(0);
    expect(leader.output).toContain("To turn leader mode on, inside cli = { … } set use_leader = true, then run this again");
    expect(readFileSync(config, "utf8")).toBe(before);

    // Dates elsewhere do not stop the check that only use_leader changed.
    await Bun.write(config, `[cli]\nsince = 1979-05-27T07:32:00Z\n`);
    await agentBus(root, ...INSTALL_GROK, "--leader");
    expect(toml(config).cli?.use_leader).toBe(true);
    expect(String(toml(config).cli?.since)).toBe("1979-05-27T07:32:00Z");
  }, 120_000);

  test("Grok leader mode: use_leader inside a multi-line string is text, not the setting", async () => {
    for (const quote of [`"""`, `'''`]) {
      const root = home();
      const config = join(root, ".grok", "config.toml");
      const before = `[cli]\ndescription = ${quote}\nuse_leader = false\n${quote}\n\n[models]\ndefault = "dspark"\n`;
      await Bun.write(config, before);
      const status = await run(root, [...INSTALL_GROK, "--leader"]);
      expect(status.code).toBe(0);
      expect(status.output).toContain("Grok leader mode is on");
      expect(toml(config).cli).toEqual({ description: "use_leader = false\n", use_leader: true });
      await agentBus(root, "uninstall", "grok");
      expect(readFileSync(config, "utf8")).toBe(before);

      // Through an edit: uninstall takes back only Agent Hub's line.
      await agentBus(root, ...INSTALL_GROK, "--leader");
      await Bun.write(config, `${readFileSync(config, "utf8")}[ui]\ntheme = "dark"\n`);
      await agentBus(root, "uninstall", "grok");
      expect(toml(config)).toEqual({ cli: { description: "use_leader = false\n" }, models: { default: "dspark" }, ui: { theme: "dark" } });
    }
  }, 60_000);

  test("Grok leader mode: a quoted use_leader = true counts as on, for install and doctor", async () => {
    for (const before of [`[cli]\n"use_leader" = true\n`, `'cli'.'use_leader' = true\n`]) {
      const root = home();
      const config = join(root, ".grok", "config.toml");
      await Bun.write(config, before);
      const output = await agentBus(root, ...INSTALL_GROK);
      expect(output).toContain("Grok leader mode is already on");
      expect(output).not.toContain(PROMPT);
      expect(readFileSync(config, "utf8").startsWith(before)).toBe(true);
      const doctor = await run(root, ["doctor", "--url", "http://127.0.0.1:9"]);
      expect(doctor.output).toContain("idle wake: leader mode on");
      expect(doctor.output).not.toContain("leader mode off");
      await agentBus(root, "uninstall", "grok");
      expect(readFileSync(config, "utf8")).toBe(before);
    }
  }, 30_000);

  test("Grok leader mode: already on is reported and left alone", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    for (const before of [`[cli]\nuse_leader = true\n`, `cli.use_leader = true\n\n[models]\ndefault = "dspark"\n`]) {
      await Bun.write(config, before);
      const { code, output } = await run(root, INSTALL_GROK, "n\n");
      expect(code).toBe(0);
      expect(output).toContain("Grok leader mode is already on");
      expect(output).not.toContain(PROMPT);
      expect(toml(config).cli?.use_leader).toBe(true);
      expect(readFileSync(config, "utf8").startsWith(before)).toBe(true);
      await agentBus(root, "uninstall", "grok");
      expect(readFileSync(config, "utf8")).toBe(before);
    }
  }, 30_000);

  test("Grok leader mode: no, --no-leader, or no terminal leave it off and say how to turn it on", async () => {
    const root = home();
    const config = join(root, ".grok", "config.toml");
    const before = `[models]\ndefault = "dspark"\n`;
    await Bun.write(config, before);

    const no = await run(root, INSTALL_GROK, "n\n");
    expect(no.code).toBe(0);
    expect(no.output).toContain(PROMPT);
    expect(no.output).toContain("Leaving Grok leader mode off. To turn it on later: agent-hub install grok --leader");
    expect(toml(config).cli).toBeUndefined();

    const flag = await agentBus(root, ...INSTALL_GROK, "--no-leader");
    expect(flag).not.toContain(PROMPT);
    expect(flag).toContain("Leaving Grok leader mode off.");
    expect(toml(config).cli).toBeUndefined();

    const quiet = await agentBus(root, ...INSTALL_GROK);
    expect(quiet).not.toContain(PROMPT);
    expect(quiet).toContain("Grok leader mode is off");
    expect(toml(config).cli).toBeUndefined();
    const doctor = await run(root, ["doctor", "--url", "http://127.0.0.1:9"]);
    expect(doctor.output).toContain("no idle wake: leader mode off");

    await expect(agentBus(root, "install", "qwen", "--leader")).rejects.toThrow("--leader is for grok only");
    await agentBus(root, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).toBe(before);
  }, 30_000);
});
