// What a bug report about Agent Hub needs of the Hub's computer (Ümit #40656): its version and operating system, as the
// form on GitHub asks for them.
import { readFileSync } from "node:fs";
import { release } from "node:os";
import type { AboutResponse } from "@agent-bus/protocol";
import hubPackage from "../../../package.json";

/** "Ubuntu 24.04.1 LTS", with "(WSL2)" inside Windows; "macOS 15.2"; else the system's own name and kernel. */
export function systemName(platform = process.platform, read = (file: string): string => readFileSync(file, "utf8"), kernel = release()): string {
  try {
    if (platform === "linux") {
      const name = /^PRETTY_NAME="?([^"\n]+)/m.exec(read("/etc/os-release"))?.[1] ?? "Linux";
      return /microsoft/i.test(kernel) ? `${name} (WSL2)` : name;
    }
    if (platform === "darwin") {
      const version = /<key>ProductVersion<\/key>\s*<string>([^<]+)/.exec(read("/System/Library/CoreServices/SystemVersion.plist"))?.[1];
      if (version) return `macOS ${version}`;
    }
  } catch {
    // Not where it usually is: the kernel's name says enough.
  }
  return `${platform} ${kernel}`;
}

export const about = (): AboutResponse => ({ version: hubPackage.version, system: systemName() });
