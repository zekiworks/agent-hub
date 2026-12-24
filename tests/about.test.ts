// The operating system a bug report about Agent Hub names (Ümit #40656), as the form asks for it.
import { expect, test } from "bun:test";
import { systemName } from "../packages/server/src/about";

test("Linux by its release name, WSL2 said, macOS by its version, and anything else by its kernel", () => {
  const ubuntu = (): string => 'NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n';
  expect(systemName("linux", ubuntu, "6.8.0-45-generic")).toBe("Ubuntu 24.04.1 LTS");
  expect(systemName("linux", ubuntu, "5.15.167.4-microsoft-standard-WSL2")).toBe("Ubuntu 24.04.1 LTS (WSL2)");
  expect(systemName("darwin", () => "<key>ProductName</key><string>macOS</string>\n<key>ProductVersion</key>\n<string>15.2</string>", "24.2.0")).toBe("macOS 15.2");
  const missing = (): string => {
    throw new Error("ENOENT");
  };
  expect(systemName("linux", missing, "6.1")).toBe("linux 6.1");
});
