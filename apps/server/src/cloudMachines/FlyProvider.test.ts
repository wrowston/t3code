// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test reads repository fixture files directly.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test resolves repository fixture paths directly.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import {
  FLY_PRESETS,
  extractFlyLoginUrl,
  mapFlyMachineSummary,
  parseFlyDefaultOrg,
  parseFlyPairingCredential,
  parseFlyVersionOutput,
  parseFlyWhoamiOutput,
  renderFlyToml,
  sanitizeFlyAppName,
} from "./FlyProvider.ts";
import { REMOTE_AGENT_DOCKERFILE, REMOTE_AGENT_ENTRYPOINT } from "./remoteAgentImage.ts";

describe("FlyProvider helpers", () => {
  it("keeps embedded remote agent Docker files in sync with docker/remote-agent", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
    const dockerfile = NodeFS.readFileSync(
      NodePath.join(repoRoot, "docker/remote-agent/Dockerfile"),
      "utf8",
    );
    const entrypoint = NodeFS.readFileSync(
      NodePath.join(repoRoot, "docker/remote-agent/entrypoint.sh"),
      "utf8",
    );
    expect(REMOTE_AGENT_DOCKERFILE).toBe(dockerfile);
    expect(REMOTE_AGENT_ENTRYPOINT).toBe(entrypoint);
  });

  it("sanitizes Fly app names with the t3-remote- prefix", () => {
    expect(sanitizeFlyAppName("My Dev Box!!", "ab12cd")).toBe("t3-remote-my-dev-box-ab12cd");
    expect(sanitizeFlyAppName(undefined, "9f8e7d")).toBe("t3-remote-9f8e7d");
    expect(sanitizeFlyAppName("___", "a1")).toBe("t3-remote-a100");
  });

  it("renders fly.toml with persistent $HOME mount, swap, and idle auto-stop", () => {
    const preset = FLY_PRESETS.find((item) => item.id === "standard")!;
    const toml = renderFlyToml({
      appName: "t3-remote-dev-123456",
      displayName: 'Dev "Primary"',
      region: "iad",
      preset,
      diskSizeGb: 20,
      autoStop: true,
    });
    expect(toml).toContain('app = "t3-remote-dev-123456"');
    expect(toml).toContain('primary_region = "iad"');
    expect(toml).toContain("swap_size_mb = 512");
    expect(toml).toContain('T3CODE_CLOUD_MACHINE_NAME = "Dev \\"Primary\\""');
    expect(toml).toContain('auto_stop_machines = "stop"');
    expect(toml).toContain("auto_start_machines = true");
    expect(toml).toContain('destination = "/home/t3"');
    expect(toml).toContain('initial_size = "20gb"');
    expect(toml).toContain('size = "shared-cpu-2x"');
    expect(toml).toContain('memory = "2048mb"');

    const alwaysOnToml = renderFlyToml({
      appName: "t3-remote-dev-123456",
      displayName: "Always On",
      region: "lhr",
      preset,
      diskSizeGb: 10,
      autoStop: false,
    });
    expect(alwaysOnToml).toContain('auto_stop_machines = "off"');
  });

  it("extracts Fly login URLs and ignores unrelated links", () => {
    expect(
      extractFlyLoginUrl(
        "Opening https://fly.io/app/auth/cli/abc123def456 ...\nIf it didn't open, visit https://example.com",
      ),
    ).toBe("https://fly.io/app/auth/cli/abc123def456");
    expect(extractFlyLoginUrl("visit https://evil.example.com/auth")).toBeNull();
  });

  it("parses fly auth whoami, version, orgs, and pairing JSON output", () => {
    expect(parseFlyWhoamiOutput('{"email":"dev@example.com"}\n')).toBe("dev@example.com");
    expect(parseFlyWhoamiOutput("dev@example.com\n")).toBe("dev@example.com");
    expect(parseFlyWhoamiOutput("Error: not logged in")).toBeNull();

    expect(parseFlyVersionOutput("flyctl v0.3.120 darwin/arm64 Commit: abc")).toBe("0.3.120");
    expect(parseFlyDefaultOrg('{"work":"Work","personal":"Personal"}')).toBe("personal");
    expect(parseFlyDefaultOrg('{"acme":"Acme Corp"}')).toBe("acme");

    expect(
      parseFlyPairingCredential(
        'Connecting...\n{\n  "id": "p1",\n  "credential": "t3pair_secret123",\n  "label": "Remote"\n}\n',
      ),
    ).toEqual({
      credential: "t3pair_secret123",
      label: "Remote",
    });
  });

  it("maps Fly machine and volume JSON into CloudMachineSummary", () => {
    const summary = mapFlyMachineSummary({
      appName: "t3-remote-box-1234",
      rawMachine: {
        id: "148ed1295c5889",
        name: "autumn-rain-42",
        state: "started",
        region: "iad",
        created_at: "2026-10-01T12:00:00Z",
        config: {
          env: { T3CODE_CLOUD_MACHINE_NAME: "My Cloud Box" },
          guest: { cpus: 2, memory_mb: 2048 },
          services: [{ autostop: "stop" }],
        },
      },
      volumes: [
        {
          id: "vol_1",
          name: "t3_home",
          size_gb: 20,
          attached_machine_id: "148ed1295c5889",
        },
      ],
      environmentId: null,
    });

    expect(summary).toEqual({
      id: "148ed1295c5889",
      providerId: "fly",
      appName: "t3-remote-box-1234",
      name: "My Cloud Box",
      state: "started",
      region: "iad",
      cpus: 2,
      memoryMb: 2048,
      diskSizeGb: 20,
      autoStop: true,
      url: "https://t3-remote-box-1234.fly.dev",
      environmentId: null,
      createdAt: "2026-10-01T12:00:00.000Z",
    });
  });
});
