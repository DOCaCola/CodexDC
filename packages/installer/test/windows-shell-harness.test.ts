import assert from "node:assert/strict";
import test from "node:test";
import {
  WINDOWS_SHELL_HARNESS_KEY,
  WINDOWS_SHELL_ENV_KEY,
  describeWindowsShellHarnessSource,
  patchWindowsShellHarnessSource,
} from "../src/windows-shell-harness";

function shellEnvironmentHydration(resultVar = "s"): string {
  return `function hydrate(${resultVar}){if(${resultVar}.status===\`loaded\`)return Object.assign(process.env,${resultVar}.userEnv),${resultVar};return ${resultVar}}`;
}

function legacyShellEnvironmentHydration(resultVar = "s"): string {
  return [
    `function hydrate(${resultVar}){if(${resultVar}.status===\`loaded\`)return Object.assign(process.env,`,
    `((__codexppNativeEnv,__codexppShellEnv)=>{`,
    `let __codexppShellPathKey=Object.keys(__codexppShellEnv).find(e=>e.toLowerCase()===\`path\`),`,
    `__codexppShellPath=__codexppShellPathKey==null?void 0:__codexppShellEnv[__codexppShellPathKey];`,
    `if(process.platform!==\`win32\`||typeof __codexppShellPath!==\`string\`||!__codexppShellPath.startsWith(\`/\`))return __codexppShellEnv;`,
    `let __codexppNativePathKey=Object.keys(__codexppNativeEnv).find(e=>e.toLowerCase()===\`path\`),`,
    `__codexppNativePath=__codexppNativePathKey==null?void 0:__codexppNativeEnv[__codexppNativePathKey];`,
    `if(typeof __codexppNativePath!==\`string\`||__codexppNativePath.length===0)return __codexppShellEnv;`,
    `return Object.fromEntries([`,
    `...Object.entries(__codexppShellEnv).filter(([e])=>e.toLowerCase()!==\`path\`),`,
    `[__codexppNativePathKey??\`Path\`,__codexppNativePath]`,
    `])`,
    `})(process.env,${resultVar}.userEnv)),/*__codexpp_windows_shell_path__*/${resultVar};return ${resultVar}}`,
  ].join("");
}

test("windows shell harness patch rewrites the restrictive SHELL guard from the live bundle", () => {
  const source = [
    "function DP(e){return e===`powershell.exe`?`powershell`:`posix`}",
    "function OP(e=m.default.env){let t=NP(e,`SHELL`);if(t!=null&&DP(t)===`powershell`)return t;let n=AP([`pwsh.exe`,`powershell.exe`],e);if(n!=null)return n;for(let t of kP(e))if((0,o.existsSync)(t))return t}",
    shellEnvironmentHydration(),
  ].join("");

  const patched = patchWindowsShellHarnessSource(source);

  assert.ok(patched);
  assert.equal(patched.changed, true);
  assert.equal(patched.strategy, "shell-env-guard-and-path");
  assert.equal(patched.matchCount, 2);
  assert.equal(patched.guardStatus, "patched");
  assert.equal(patched.envStatus, "patched");
  assert.match(
    patched.source,
    new RegExp(
      String.raw`let t=NP\(e,\`SHELL\`\);if\(t!=null&&t\.length>0\)return t;/\*${WINDOWS_SHELL_HARNESS_KEY}\*/`,
    ),
  );
  assert.match(
    patched.source,
    new RegExp(String.raw`/\*${WINDOWS_SHELL_ENV_KEY}\*/`),
  );
  assert.doesNotMatch(patched.source, /DP\(t\)===`powershell`/);
});

test("windows shell harness patch rewrites the regex-based guard from current Store bundles", () => {
  const source = [
    "function GJ(e){let t=KJ(e,`SHELL`);if(t!=null&&/(?:^|[\\\\/])(?:pwsh|powershell)(?:\\.exe)?$/i.test(t))return t;let n=[[KJ(e,`SystemRoot`)??`C:\\\\Windows`,`System32`,`WindowsPowerShell`,`v1.0`]]}",
    shellEnvironmentHydration(),
  ].join("");

  const patched = patchWindowsShellHarnessSource(source);

  assert.ok(patched);
  assert.equal(patched.changed, true);
  assert.equal(patched.strategy, "shell-env-guard-and-path");
  assert.equal(patched.matchCount, 2);
  assert.equal(patched.guardStatus, "patched");
  assert.equal(patched.envStatus, "patched");
  assert.match(
    patched.source,
    new RegExp(
      String.raw`let t=KJ\(e,\`SHELL\`\);if\(t!=null&&t\.length>0\)return t;/\*${WINDOWS_SHELL_HARNESS_KEY}\*/`,
    ),
  );
  assert.doesNotMatch(patched.source, /pwsh\|powershell.*\.test\(t\)/);
});

test("windows shell harness handles either comparison order across minified bundles", () => {
  for (const shellVar of ["t", "$shell"]) {
    for (const quote of ['"', "'", "`"]) {
      for (const nullCheck of [`${shellVar}!=null`, `null!=${shellVar}`]) {
        const source = String.raw`function select(e){let ${shellVar}=read(e,${quote}SHELL${quote});if(${nullCheck}&&/(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(${shellVar}))return ${shellVar};return "powershell.exe"}`;
        const diagnostics = describeWindowsShellHarnessSource(source);
        assert.equal(diagnostics.restrictiveMatches, 1);
        const patched = patchWindowsShellHarnessSource(source);
        assert.ok(patched);
        assert.equal(patched.guardStatus, "patched");
        assert.equal(patched.matchCount, 1);
        const select = new Function("read", `${patched.source};return select`)(
          (env: Record<string, string>, key: string) => env[key],
        );
        assert.equal(select({ SHELL: "C:\\msys64\\usr\\bin\\bash.exe" }), "C:\\msys64\\usr\\bin\\bash.exe");
        assert.equal(select({ SHELL: "pwsh.exe" }), "pwsh.exe");
        assert.equal(select({ SHELL: "" }), "powershell.exe");
        assert.equal(select({}), "powershell.exe");
        assert.equal(patchWindowsShellHarnessSource(patched.source)?.changed, false);

        const permissive = source.replace(
          String.raw`/(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(${shellVar})`,
          `${shellVar}.length>0`,
        );
        assert.equal(describeWindowsShellHarnessSource(permissive).permissiveMatches, 1);
        const upstreamFixed = patchWindowsShellHarnessSource(permissive);
        assert.equal(upstreamFixed?.guardStatus, "already-fixed");
        assert.equal(upstreamFixed?.changed, false);
      }
    }
  }
});

test("windows shell harness preserves native environment with literal-first loaded checks", () => {
  const source = 'function hydrate(s){if("loaded"===s.status)return Object.assign(process.env,s.userEnv),s;return s}';
  assert.equal(describeWindowsShellHarnessSource(source).envHydrationMatches, 1);
  const patched = patchWindowsShellHarnessSource(source);
  assert.ok(patched);
  assert.equal(patched.envStatus, "patched");
  const processMock = {
    platform: "win32",
    env: { Path: "C:\\Windows;C:\\msys64\\usr\\bin", HOME: "C:\\Users\\Example" } as Record<string, string>,
  };
  const hydrate = new Function("process", `${patched.source};return hydrate`)(processMock);
  const result = { status: "loaded", userEnv: { PATH: "/usr/bin", HOME: "/c/Users/Example", SHELL: "/usr/bin/bash" } };
  assert.equal(hydrate(result), result);
  assert.deepEqual(processMock.env, {
    Path: "C:\\Windows;C:\\msys64\\usr\\bin",
    HOME: "C:\\Users\\Example",
    SHELL: "/usr/bin/bash",
  });
  assert.equal(patchWindowsShellHarnessSource(patched.source)?.changed, false);
});

test("windows shell harness preserves native environment when hydration is a logical expression", () => {
  // Shape used by Codex 26.1201: the loaded check guards a comma expression instead of an if/return.
  const source = 'function hydrate(c,d){"loaded"===c.status&&(Object.assign(process.env,c.userEnv),null!=d&&(process.env.CODEX_HOME=d));return c}';
  assert.equal(describeWindowsShellHarnessSource(source).envHydrationMatches, 1);
  const patched = patchWindowsShellHarnessSource(source);
  assert.ok(patched);
  assert.equal(patched.envStatus, "patched");
  const processMock = {
    platform: "win32",
    env: { Path: "C:\\Windows;C:\\msys64\\usr\\bin", HOME: "C:\\Users\\Example" } as Record<string, string>,
  };
  const hydrate = new Function("process", `${patched.source};return hydrate`)(processMock);
  const result = { status: "loaded", userEnv: { PATH: "/usr/bin", HOME: "/c/Users/Example", SHELL: "/usr/bin/bash" } };
  assert.equal(hydrate(result, "C:\\Users\\Example\\.codex"), result);
  assert.deepEqual(processMock.env, {
    Path: "C:\\Windows;C:\\msys64\\usr\\bin",
    HOME: "C:\\Users\\Example",
    SHELL: "/usr/bin/bash",
    CODEX_HOME: "C:\\Users\\Example\\.codex",
  });
  assert.equal(patchWindowsShellHarnessSource(patched.source)?.changed, false);
});

test("26.1209 entry-wise hydration preserves the native environment and the upstream token exclusion", () => {
  const source = [
    'function hydrate(c,d,notify){"loaded"===c.status&&(function(e){',
    'for(let[t,a]of Object.entries(e))"CODEX_ACCESS_TOKEN"!==("win32"===process.platform?t.toUpperCase():t)&&(process.env[t]=a);',
    'null!=d&&(process.env.CODEX_HOME=d)}(c.userEnv),notify())}',
  ].join("");
  assert.equal(describeWindowsShellHarnessSource(source).envHydrationMatches, 1);
  const patched = patchWindowsShellHarnessSource(source);
  assert.ok(patched);
  assert.equal(patched.envStatus, "patched");
  assert.equal(patchWindowsShellHarnessSource(patched.source)?.changed, false);

  const processMock = { platform: "win32", env: { Path: "C:\\Windows", CODEX_ACCESS_TOKEN: "native" } };
  const hydrate = new Function("process", `${patched.source};return hydrate`)(processMock);
  const userEnv = { PATH: "/usr/bin", TMP: "/tmp", codex_access_token: "shell", KEEP: "yes" };
  let notifications = 0;
  const notify = () => notifications++;
  hydrate({ status: "failed", userEnv }, "override", notify);
  assert.deepEqual(processMock.env, { Path: "C:\\Windows", CODEX_ACCESS_TOKEN: "native" });
  assert.equal(notifications, 0);
  hydrate({ status: "loaded", userEnv }, "override", notify);
  assert.deepEqual(processMock.env, {
    Path: "C:\\Windows", CODEX_ACCESS_TOKEN: "native", KEEP: "yes", CODEX_HOME: "override",
  });
  assert.equal(notifications, 1);

  for (const unrelated of [
    source.replace("(c.userEnv)", "(other.userEnv)"),
    source.replace("Object.entries(e)", "Object.entries(other)"),
    source.replace("process.env[t]=a", "process.env[t]=another"),
  ]) {
    assert.equal(describeWindowsShellHarnessSource(unrelated).envHydrationMatches, 0);
    assert.equal(patchWindowsShellHarnessSource(unrelated), null);
  }
});

test("windows shell harness does not patch guards or hydrations for different variables", () => {
  for (const source of [
    'function select(e){let t=read(e,"SHELL");if(null!=other&&/powershell/i.test(t))return t}',
    'function select(e){let t=read(e,"SHELL");if(null!=t&&/unrelated/i.test(t))return t}',
    'function hydrate(s){if("loaded"===s.status)return Object.assign(process.env,other.userEnv),s}',
    'function hydrate(s){if(s.status==="loaded")return Object.assign(process.env,other.userEnv),s}',
    'function hydrate(s){"loaded"===s.status&&(Object.assign(process.env,other.userEnv),s)}',
  ]) {
    assert.equal(patchWindowsShellHarnessSource(source), null);
  }
});

test("windows shell harness patch is idempotent after marker insertion", () => {
  const first = patchWindowsShellHarnessSource(
    [
      "function DP(e){return e===`powershell.exe`?`powershell`:`posix`}",
      "function OP(e=m.default.env){let t=NP(e,`SHELL`);if(t!=null&&DP(t)===`powershell`)return t;let n=AP([`pwsh.exe`,`powershell.exe`],e);if(n!=null)return n}",
      shellEnvironmentHydration(),
    ].join(""),
  );
  assert.ok(first);

  const patched = patchWindowsShellHarnessSource(first.source);

  assert.ok(patched);
  assert.equal(patched.changed, false);
  assert.equal(patched.strategy, "already-patched");
  assert.equal(patched.guardStatus, "already-patched");
  assert.equal(patched.envStatus, "already-patched");
});

test("windows shell harness patch upgrades an existing guard-only installation", () => {
  const source = [
    "function DP(e){return e===`powershell.exe`?`powershell`:`posix`}",
    "function OP(e=m.default.env){let t=NP(e,`SHELL`);if(t!=null&&t.length>0)return t;/*__codexpp_windows_shell_harness__*/let n=AP([`pwsh.exe`,`powershell.exe`],e);if(n!=null)return n}",
    shellEnvironmentHydration(),
  ].join("");

  const patched = patchWindowsShellHarnessSource(source);

  assert.ok(patched);
  assert.equal(patched.changed, true);
  assert.equal(patched.strategy, "shell-env-path");
  assert.equal(patched.guardStatus, "already-patched");
  assert.equal(patched.envStatus, "patched");
  assert.match(
    patched.source,
    new RegExp(String.raw`/\*${WINDOWS_SHELL_ENV_KEY}\*/`),
  );
});

test("windows shell harness patch upgrades the legacy PATH-only hydration patch", () => {
  const source = [
    "function OP(e=m.default.env){let t=NP(e,`SHELL`);if(t!=null&&t.length>0)return t;/*__codexpp_windows_shell_harness__*/let n=AP([`pwsh.exe`,`powershell.exe`],e);if(n!=null)return n}",
    legacyShellEnvironmentHydration(),
  ].join("");

  const patched = patchWindowsShellHarnessSource(source);

  assert.ok(patched);
  assert.equal(patched.changed, true);
  assert.equal(patched.guardStatus, "already-patched");
  assert.equal(patched.envStatus, "patched");
  assert.match(
    patched.source,
    new RegExp(String.raw`/\*${WINDOWS_SHELL_ENV_KEY}\*/`),
  );
  assert.doesNotMatch(patched.source, /__codexpp_windows_shell_path__/);
});

test("windows shell harness patch treats an upstream permissive guard as already fixed", () => {
  const source = [
    "function OP(e=m.default.env){let t=NP(e,`SHELL`);if(t!=null&&t.length>0)return t;let n=AP([`pwsh.exe`,`powershell.exe`],e);if(n!=null)return n}",
    shellEnvironmentHydration(),
  ].join("");

  const patched = patchWindowsShellHarnessSource(source);

  assert.ok(patched);
  assert.equal(patched.changed, true);
  assert.equal(patched.strategy, "shell-env-path");
  assert.equal(patched.guardStatus, "already-fixed");
  assert.equal(patched.envStatus, "patched");
});

test("windows shell harness preserves native Windows variables for a POSIX shell", () => {
  const source = [
    shellEnvironmentHydration(),
    "globalThis.result=hydrate({status:`loaded`,userEnv:{PATH:`/usr/bin:/c/Program Files/nodejs`,Path:`/duplicate`,TEMP:`/tmp`,TMP:`/tmp`,HOME:`/c/Users/Example User`,PWD:`/d/project`,OLDPWD:`/d`,SHLVL:`2`,_:`/usr/bin/env`,SHELL:`/usr/bin/bash`,MSYSTEM:`UCRT64`,KEEP:`yes`}});",
  ].join("");

  const patched = patchWindowsShellHarnessSource(source);
  assert.ok(patched);

  const processMock = {
    platform: "win32",
    env: {
      Path: "C:\\WINDOWS\\System32;C:\\msys64\\usr\\bin;C:\\Program Files\\nodejs",
      TEMP: "C:\\Users\\Example User\\AppData\\Local\\Temp",
      TMP: "C:\\Users\\Example User\\AppData\\Local\\Temp",
      HOME: "C:\\Users\\Example User",
      PWD: "D:\\Projekte\\Codex Desktop App Fork",
    } as Record<string, string>,
  };
  const context: Record<string, unknown> = {};
  new Function("process", "globalThis", patched.source)(processMock, context);

  assert.equal(
    processMock.env.Path,
    "C:\\WINDOWS\\System32;C:\\msys64\\usr\\bin;C:\\Program Files\\nodejs",
  );
  assert.equal(processMock.env.PATH, undefined);
  assert.equal(processMock.env.TEMP, "C:\\Users\\Example User\\AppData\\Local\\Temp");
  assert.equal(processMock.env.TMP, "C:\\Users\\Example User\\AppData\\Local\\Temp");
  assert.equal(processMock.env.HOME, "C:\\Users\\Example User");
  assert.equal(processMock.env.PWD, "D:\\Projekte\\Codex Desktop App Fork");
  assert.equal(processMock.env.OLDPWD, undefined);
  assert.equal(processMock.env.SHLVL, undefined);
  assert.equal(processMock.env._, undefined);
  assert.equal(processMock.env.SHELL, "/usr/bin/bash");
  assert.equal(processMock.env.MSYSTEM, "UCRT64");
  assert.equal(processMock.env.KEEP, "yes");
  assert.equal(
    Object.keys(processMock.env).filter((key) => key.toLowerCase() === "path")
      .length,
    1,
  );
});

test("windows shell harness leaves native shell PATH values unchanged", () => {
  const source = [
    shellEnvironmentHydration(),
    "hydrate({status:`loaded`,userEnv:{Path:`C:\\\\Tools;C:\\\\Windows`,KEEP:`yes`}});",
  ].join("");
  const patched = patchWindowsShellHarnessSource(source);
  assert.ok(patched);

  const processMock = {
    platform: "win32",
    env: { Path: "C:\\Original" } as Record<string, string>,
  };
  new Function("process", patched.source)(processMock);

  assert.equal(processMock.env.Path, "C:\\Tools;C:\\Windows");
  assert.equal(processMock.env.KEEP, "yes");
});

test("windows shell harness leaves POSIX PATH unchanged outside Windows", () => {
  const source = [
    shellEnvironmentHydration(),
    "hydrate({status:`loaded`,userEnv:{PATH:`/usr/local/bin:/usr/bin`,KEEP:`yes`}});",
  ].join("");
  const patched = patchWindowsShellHarnessSource(source);
  assert.ok(patched);

  const processMock = {
    platform: "linux",
    env: { PATH: "/native/bin" } as Record<string, string>,
  };
  new Function("process", patched.source)(processMock);

  assert.equal(processMock.env.PATH, "/usr/local/bin:/usr/bin");
  assert.equal(processMock.env.KEEP, "yes");
});

test("windows shell harness leaves shell PATH unchanged when no native PATH exists", () => {
  const source = [
    shellEnvironmentHydration(),
    "hydrate({status:`loaded`,userEnv:{PATH:`/usr/local/bin:/usr/bin`,KEEP:`yes`}});",
  ].join("");
  const patched = patchWindowsShellHarnessSource(source);
  assert.ok(patched);

  const processMock = {
    platform: "win32",
    env: {} as Record<string, string>,
  };
  new Function("process", patched.source)(processMock);

  assert.equal(processMock.env.PATH, "/usr/local/bin:/usr/bin");
  assert.equal(processMock.env.KEEP, "yes");
});

test("windows shell harness diagnostics report the restrictive guard", () => {
  const source =
    "function OP(e=m.default.env){let t=NP(e,`SHELL`);if(t!=null&&DP(t)===`powershell`)return t;let n=AP([`pwsh.exe`,`powershell.exe`],e)}";

  const diagnostics = describeWindowsShellHarnessSource(source);

  assert.equal(diagnostics.hasMarker, false);
  assert.equal(diagnostics.hasEnvMarker, false);
  assert.equal(diagnostics.hasLegacyPathMarker, false);
  assert.equal(diagnostics.restrictiveMatches, 1);
  assert.equal(diagnostics.permissiveMatches, 0);
  assert.equal(diagnostics.envHydrationMatches, 0);
  assert.equal(diagnostics.legacyEnvHydrationMatches, 0);
  assert.match(diagnostics.snippet ?? "", /SHELL/);
});

test("windows shell harness diagnostics report the current regex-based guard", () => {
  const source =
    "function GJ(e){let t=KJ(e,`SHELL`);if(t!=null&&/(?:^|[\\\\/])(?:pwsh|powershell)(?:\\.exe)?$/i.test(t))return t}";

  const diagnostics = describeWindowsShellHarnessSource(source);

  assert.equal(diagnostics.restrictiveMatches, 1);
  assert.equal(diagnostics.permissiveMatches, 0);
  assert.match(diagnostics.snippet ?? "", /pwsh\|powershell/);
});
