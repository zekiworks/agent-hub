import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// A filtered repository need not still use the installer's sparse checkout. Change
// a screenshot between releases so a missing download cannot hide behind a cache hit.
const installer = readFileSync(path.join(import.meta.dir, "../install.sh"), "utf8");
const prefetch = installer.match(/^prefetch_release\(\) \{[^]*?^\}/m)?.[0];
for (const mode of ["stock", "disabled", "never", "custom", "cone"]) {
  test(`installer prefetch permits offline checkout and rollback: ${mode}`, () => {
    expect(prefetch).toBeDefined();
    const cwd = mkdtempSync(path.join(tmpdir(), "hub-prefetch-"));
    try {
      const result = Bun.spawnSync(["sh", "-euc", `
        ${prefetch}
        git init -q src
        git -C src config uploadpack.allowFilter true
        mkdir -p src/docs/media
        for rev in old new; do
          echo "$rev code" >src/code
          echo "$rev image" >src/docs/media/image
          git -C src add .
          git -C src -c user.name=test -c user.email=test@localhost commit -qm "$rev"
          git -C src tag "$rev"
        done
        REPO_DIR="$PWD/my checkout"
        git clone -q --no-checkout --filter=blob:none "file://$PWD/src" "$REPO_DIR"
        g() { git -C "$REPO_DIR" "$@"; }
        if [ "$mode" != never ]; then g sparse-checkout set --no-cone '/*' '!/docs/media/'; fi
        g checkout -q --detach old
        case $mode in
          disabled) g sparse-checkout disable ;;
          custom) g sparse-checkout set --no-cone '/*' '!/docs/media/' '/docs/media/image' ;;
          cone) g sparse-checkout set --cone docs ;;
        esac
        patterns() { g sparse-checkout list 2>/dev/null || echo off; }
        before=$(patterns)
        prefetch_release new
        test "$(patterns)" = "$before"
        export GIT_ALLOW_PROTOCOL=none
        for rev in new old; do
          g checkout -q --detach "$rev"
          test "$(cat "$REPO_DIR/code")" = "$rev code"
          if [ "$mode" = stock ]; then
            test ! -e "$REPO_DIR/docs/media/image"
            g rev-list --objects --missing=print HEAD^{tree} -- docs/media | grep -q '^?'
          else
            test "$(cat "$REPO_DIR/docs/media/image")" = "$rev image"
          fi
          test -z "$(g status --porcelain)"
        done
      `], { cwd, env: { ...process.env, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", mode } });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
