import {
  CloudMachineOperationError,
  ExecutionEnvironmentDescriptor,
  type CloudMachineAuthStatus,
  type CloudMachinePairingInfo,
  type CloudMachineProviderDescriptor,
  type CloudMachineProvisionInput,
  type CloudMachineSizePreset,
  type CloudMachineState,
  type CloudMachineSummary,
  type EnvironmentId,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import {
  CommandResolutionCache,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { CloudMachineRef, CloudProvider } from "./CloudProvider.ts";
import { REMOTE_AGENT_DOCKERFILE, REMOTE_AGENT_ENTRYPOINT } from "./remoteAgentImage.ts";

const FLY_APP_NAME_PREFIX = "t3-remote-";
const FLY_VOLUME_NAME = "t3_home";
const FLY_INTERNAL_PORT = 3773;
const FLY_SWAP_SIZE_MB = 512;
const FLY_LOGIN_URL_PATTERN = /https:\/\/fly\.io\/app\/auth\/[^\s"'<>]+/u;
const FLY_VERSION_PATTERN = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u;
const FLY_APP_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;
const FLY_MACHINE_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/u;
const FLY_REGION_PATTERN = /^[a-z]{3}$/u;

const FLY_INSTALL_COMMAND_POSIX = "curl -L https://fly.io/install.sh | sh";
const FLY_INSTALL_COMMAND_WINDOWS = 'pwsh -Command "iwr https://fly.io/install.ps1 -useb | iex"';

interface FlyPresetConfig extends CloudMachineSizePreset {
  readonly flySize: string;
}

export const FLY_PRESETS: ReadonlyArray<FlyPresetConfig> = [
  {
    id: "starter",
    label: "Starter",
    description: "1 shared vCPU · 1 GB RAM",
    cpus: 1,
    cpuKind: "shared",
    memoryMb: 1024,
    flySize: "shared-cpu-1x",
  },
  {
    id: "standard",
    label: "Standard",
    description: "2 shared vCPUs · 2 GB RAM",
    cpus: 2,
    cpuKind: "shared",
    memoryMb: 2048,
    flySize: "shared-cpu-2x",
  },
  {
    id: "plus",
    label: "Plus",
    description: "4 shared vCPUs · 4 GB RAM",
    cpus: 4,
    cpuKind: "shared",
    memoryMb: 4096,
    flySize: "shared-cpu-4x",
  },
  {
    id: "performance-s",
    label: "Performance S",
    description: "2 dedicated vCPUs · 8 GB RAM",
    cpus: 2,
    cpuKind: "performance",
    memoryMb: 8192,
    flySize: "performance-2x",
  },
  {
    id: "performance-m",
    label: "Performance M",
    description: "4 dedicated vCPUs · 16 GB RAM",
    cpus: 4,
    cpuKind: "performance",
    memoryMb: 16384,
    flySize: "performance-4x",
  },
];

const FLY_REGIONS = [
  { id: "iad", label: "Ashburn, VA (US East)" },
  { id: "ewr", label: "Secaucus, NJ (US East)" },
  { id: "ord", label: "Chicago, IL (US Central)" },
  { id: "dfw", label: "Dallas, TX (US South)" },
  { id: "sjc", label: "San Jose, CA (US West)" },
  { id: "lax", label: "Los Angeles, CA (US West)" },
  { id: "lhr", label: "London, UK (Europe)" },
  { id: "ams", label: "Amsterdam, NL (Europe)" },
  { id: "fra", label: "Frankfurt, DE (Europe)" },
  { id: "nrt", label: "Tokyo, JP (Asia)" },
  { id: "sin", label: "Singapore (Asia)" },
  { id: "syd", label: "Sydney, AU (Oceania)" },
] as const;

const FLY_DISK_SIZE_GB_OPTIONS = [10, 20, 50, 100] as const;

export function flyProviderDescriptor(platform: NodeJS.Platform): CloudMachineProviderDescriptor {
  return {
    id: "fly",
    displayName: "Fly.io",
    regions: [...FLY_REGIONS],
    defaultRegion: "iad",
    presets: FLY_PRESETS.map(({ flySize: _flySize, ...preset }) => preset),
    defaultPresetId: "standard",
    diskSizeGbOptions: [...FLY_DISK_SIZE_GB_OPTIONS],
    defaultDiskSizeGb: 10,
    canInstallCli: true,
    installCommandHint:
      platform === "win32" ? FLY_INSTALL_COMMAND_WINDOWS : FLY_INSTALL_COMMAND_POSIX,
  };
}

const FlyWhoamiJson = Schema.Struct({
  email: Schema.optional(Schema.String),
});

const FlyAppJson = Schema.Struct({
  Name: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  Status: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
});

const FlyVolumeJson = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  size_gb: Schema.optional(Schema.Number),
  region: Schema.optional(Schema.String),
  attached_machine_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const FlyMachineServiceJson = Schema.Struct({
  autostop: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
});

const FlyMachineJson = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  region: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  config: Schema.optional(
    Schema.Struct({
      env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      guest: Schema.optional(
        Schema.Struct({
          cpus: Schema.optional(Schema.Number),
          memory_mb: Schema.optional(Schema.Number),
        }),
      ),
      services: Schema.optional(Schema.Array(FlyMachineServiceJson)),
    }),
  ),
});

const IssuedPairingCredentialJson = Schema.Struct({
  credential: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.optional(Schema.String),
});

const isCloudMachineOperationError = Schema.is(CloudMachineOperationError);
const decodeFlyWhoamiJson = Schema.decodeUnknownOption(Schema.fromJsonString(FlyWhoamiJson));
const decodeFlyAppsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(FlyAppJson)),
);
const decodeFlyMachinesJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(FlyMachineJson)),
);
const decodeFlyVolumesJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(FlyVolumeJson)),
);
const decodeIssuedPairingJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(IssuedPairingCredentialJson),
);
const decodeOrgsRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeDescriptor = Schema.decodeUnknownOption(ExecutionEnvironmentDescriptor);

export function sanitizeFlyAppName(name: string | undefined, suffix: string): string {
  const cleanSuffix = suffix
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 6)
    .padEnd(4, "0");
  const slug = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 14)
    .replace(/-+$/g, "");
  return slug.length > 0
    ? `${FLY_APP_NAME_PREFIX}${slug}-${cleanSuffix}`
    : `${FLY_APP_NAME_PREFIX}${cleanSuffix}`;
}

function escapeTomlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", " ");
}

export function renderFlyToml(input: {
  readonly appName: string;
  readonly displayName: string;
  readonly region: string;
  readonly preset: FlyPresetConfig;
  readonly diskSizeGb: number;
  readonly autoStop: boolean;
}): string {
  const autoStopValue = input.autoStop ? '"stop"' : '"off"';
  return [
    `app = "${escapeTomlString(input.appName)}"`,
    `primary_region = "${escapeTomlString(input.region)}"`,
    `swap_size_mb = ${FLY_SWAP_SIZE_MB}`,
    "",
    "[env]",
    '  T3CODE_CLOUD_MANAGED = "1"',
    `  T3CODE_CLOUD_MACHINE_NAME = "${escapeTomlString(input.displayName)}"`,
    "",
    "[http_service]",
    `  internal_port = ${FLY_INTERNAL_PORT}`,
    "  force_https = true",
    `  auto_stop_machines = ${autoStopValue}`,
    "  auto_start_machines = true",
    "  min_machines_running = 0",
    "",
    "[[mounts]]",
    `  source = "${FLY_VOLUME_NAME}"`,
    '  destination = "/home/t3"',
    `  initial_size = "${input.diskSizeGb}gb"`,
    "",
    "[[vm]]",
    `  size = "${escapeTomlString(input.preset.flySize)}"`,
    `  memory = "${input.preset.memoryMb}mb"`,
    "",
  ].join("\n");
}

export function extractFlyLoginUrl(output: string): string | null {
  const match = FLY_LOGIN_URL_PATTERN.exec(output);
  if (!match) return null;
  return match[0].replace(/[).,;]+$/u, "");
}

export function parseFlyWhoamiOutput(output: string): string | null {
  const trimmed = output.trim();
  if (trimmed.length === 0) return null;
  const decoded = decodeFlyWhoamiJson(trimmed);
  if (Option.isSome(decoded) && decoded.value.email?.trim()) {
    return decoded.value.email.trim();
  }
  const jsonObject = extractJsonObject(trimmed);
  if (jsonObject !== null) {
    const extracted = decodeFlyWhoamiJson(jsonObject);
    if (Option.isSome(extracted) && extracted.value.email?.trim()) {
      return extracted.value.email.trim();
    }
  }
  const firstLine = trimmed.split(/\r?\n/u)[0]?.trim() ?? "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(firstLine) ? firstLine : null;
}

export function parseFlyVersionOutput(output: string): string | null {
  const match = FLY_VERSION_PATTERN.exec(output);
  return match?.[1] ?? null;
}

export function parseFlyPairingCredential(output: string): {
  readonly credential: string;
  readonly label: string | null;
} | null {
  const jsonObject = extractJsonObject(output);
  if (jsonObject === null) return null;
  const decoded = decodeIssuedPairingJson(jsonObject);
  if (Option.isNone(decoded)) return null;
  return {
    credential: decoded.value.credential,
    label: decoded.value.label?.trim() || null,
  };
}

export function parseFlyDefaultOrg(output: string): string {
  const jsonObject = extractJsonObject(output) ?? output.trim();
  const decoded = decodeOrgsRecord(jsonObject);
  if (Option.isNone(decoded)) return "personal";
  const slugs = Object.keys(decoded.value).filter((key) => key.trim().length > 0);
  if (slugs.includes("personal")) return "personal";
  return slugs[0] ?? "personal";
}

function normalizeFlyMachineState(raw: string | undefined): CloudMachineState {
  switch (raw?.toLowerCase()) {
    case "started":
      return "started";
    case "stopped":
    case "suspended":
      return "stopped";
    case "starting":
      return "starting";
    case "stopping":
    case "suspending":
      return "stopping";
    case "created":
    case "creating":
      return "creating";
    case "destroying":
    case "destroyed":
      return "destroying";
    default:
      return "unknown";
  }
}

export function mapFlyMachineSummary(input: {
  readonly appName: string;
  readonly rawMachine: typeof FlyMachineJson.Type;
  readonly volumes: ReadonlyArray<typeof FlyVolumeJson.Type>;
  readonly environmentId: EnvironmentId | null;
}): CloudMachineSummary {
  const attachedVolume =
    input.volumes.find((vol) => vol.attached_machine_id === input.rawMachine.id) ??
    input.volumes.find((vol) => vol.name === FLY_VOLUME_NAME) ??
    input.volumes[0];
  const services = input.rawMachine.config?.services ?? [];
  const autoStop = services.some((svc) => svc.autostop === true || svc.autostop === "stop");
  const displayName =
    input.rawMachine.config?.env?.T3CODE_CLOUD_MACHINE_NAME?.trim() ||
    input.rawMachine.name?.trim() ||
    input.appName;
  const parsedCreatedAt = input.rawMachine.created_at
    ? DateTime.make(input.rawMachine.created_at)
    : Option.none<DateTime.Utc>();
  const createdAt = Option.isSome(parsedCreatedAt)
    ? DateTime.formatIso(parsedCreatedAt.value)
    : null;

  return {
    id: input.rawMachine.id,
    providerId: "fly",
    appName: input.appName,
    name: displayName,
    state: normalizeFlyMachineState(input.rawMachine.state),
    region: input.rawMachine.region?.trim() || "unknown",
    cpus:
      typeof input.rawMachine.config?.guest?.cpus === "number"
        ? Math.trunc(input.rawMachine.config.guest.cpus)
        : null,
    memoryMb:
      typeof input.rawMachine.config?.guest?.memory_mb === "number"
        ? Math.trunc(input.rawMachine.config.guest.memory_mb)
        : null,
    diskSizeGb:
      typeof attachedVolume?.size_gb === "number" ? Math.trunc(attachedVolume.size_gb) : null,
    autoStop,
    url: `https://${input.appName}.fly.dev`,
    environmentId: input.environmentId,
    createdAt,
  };
}

function withFlyBinPath(
  baseEnv: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  path: Path.Path,
): NodeJS.ProcessEnv {
  const cleaned = stripAppImageRuntimeEnv(baseEnv);
  const flyBinDir = path.join(home, ".fly", "bin");
  const pathKey =
    platform === "win32"
      ? (Object.keys(cleaned).find((key) => key.toUpperCase() === "PATH") ?? "Path")
      : "PATH";
  const sep = platform === "win32" ? ";" : ":";
  const current = cleaned[pathKey] ?? "";
  const entries = current.split(sep).filter((entry) => entry.length > 0);
  if (!entries.includes(flyBinDir)) {
    entries.push(flyBinDir);
  }
  return {
    ...cleaned,
    [pathKey]: entries.join(sep),
    FLY_NO_UPDATE_CHECK: "1",
  };
}

function flyError(operation: string, detail: string, cause?: unknown): CloudMachineOperationError {
  return new CloudMachineOperationError({
    providerId: "fly",
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
}

function assertSafeFlyRef(ref: CloudMachineRef, operation: string) {
  if (!FLY_APP_NAME_PATTERN.test(ref.appName) || !FLY_MACHINE_ID_PATTERN.test(ref.machineId)) {
    return Effect.fail(flyError(operation, "Invalid Fly.io app or machine identifier."));
  }
  return Effect.void;
}

export const makeFlyProvider = Effect.fn("FlyProvider.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const baseEnv = yield* HostProcess.Environment;
  const commandCache = yield* Effect.serviceOption(CommandResolutionCache);

  const descriptor = flyProviderDescriptor(platform);
  const getEnv = () => withFlyBinPath(baseEnv, home, platform, path);

  const resolveFlyBinary = Effect.fn("FlyProvider.resolveBinary")(function* () {
    const env = getEnv();
    for (const candidate of ["flyctl", "fly"]) {
      const resolved = yield* resolveCommandPath(candidate, { env }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      if (resolved !== null) {
        return { executablePath: resolved, env };
      }
    }
    return null;
  });

  const requireFlyBinary = Effect.fn("FlyProvider.requireBinary")(function* (operation: string) {
    const found = yield* resolveFlyBinary();
    if (found === null) {
      return yield* flyError(operation, "Fly CLI (flyctl) is not installed on this machine.");
    }
    return found;
  });

  const runFly = Effect.fn("FlyProvider.runFly")(function* (
    operation: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly cwd?: string;
      readonly timeout?: Duration.Input;
      readonly maxBytes?: number;
    },
  ) {
    const { executablePath, env } = yield* requireFlyBinary(operation);
    const spawn = yield* resolveSpawnCommand(executablePath, args, { env });
    return yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(spawn.command, spawn.args, {
          env,
          extendEnv: false,
          shell: spawn.shell,
          stdin: "ignore",
          cwd: options?.cwd ?? home,
          forceKillAfter: "3 seconds",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({
            stream: child.stdout,
            maxBytes: options?.maxBytes ?? 256 * 1024,
          }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: 64 * 1024 }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return {
        exitCode: Number(exitCode),
        stdout: stdout.text,
        stderr: stderr.text,
      };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: options?.timeout ?? "60 seconds",
        orElse: () => Effect.fail(flyError(operation, "The Fly CLI command timed out.")),
      }),
      Effect.catchIf(
        (cause) => !isCloudMachineOperationError(cause),
        (cause) => Effect.fail(flyError(operation, "Failed to run the Fly CLI.", cause)),
      ),
    );
  });

  const probeEnvironmentDescriptor = Effect.fn("FlyProvider.probeEnvironmentDescriptor")(function* (
    appUrl: string,
    timeout: Duration.Input = "2 seconds",
  ) {
    const request = HttpClientRequest.get(`${appUrl}/.well-known/t3/environment`);
    return yield* httpClient.execute(request).pipe(
      Effect.flatMap((response) =>
        response.status === 200
          ? response.json.pipe(Effect.map((json) => decodeDescriptor(json)))
          : Effect.succeed(Option.none<ExecutionEnvironmentDescriptor>()),
      ),
      Effect.scoped,
      Effect.timeoutOption(timeout),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(() => Option.none<ExecutionEnvironmentDescriptor>()),
    );
  });

  const checkAuth: CloudProvider["checkAuth"] = Effect.gen(function* () {
    const found = yield* resolveFlyBinary();
    if (found === null) {
      return {
        providerId: "fly",
        cliInstalled: false,
        cliVersion: null,
        authenticated: false,
        accountEmail: null,
        detail: null,
      } satisfies CloudMachineAuthStatus;
    }

    const versionResult = yield* runFly("checkAuth", ["version"], { timeout: "10 seconds" }).pipe(
      Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })),
    );
    const cliVersion =
      versionResult.exitCode === 0
        ? parseFlyVersionOutput(`${versionResult.stdout}\n${versionResult.stderr}`)
        : null;

    const whoamiResult = yield* runFly("checkAuth", ["auth", "whoami", "--json"], {
      timeout: "15 seconds",
    }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));

    if (whoamiResult.exitCode !== 0) {
      return {
        providerId: "fly",
        cliInstalled: true,
        cliVersion,
        authenticated: false,
        accountEmail: null,
        detail: null,
      } satisfies CloudMachineAuthStatus;
    }

    const accountEmail = parseFlyWhoamiOutput(whoamiResult.stdout);
    return {
      providerId: "fly",
      cliInstalled: true,
      cliVersion,
      authenticated: true,
      accountEmail,
      detail: null,
    } satisfies CloudMachineAuthStatus;
  }).pipe(Effect.withSpan("FlyProvider.checkAuth"));

  const installCli: NonNullable<CloudProvider["installCli"]> = Effect.fn("FlyProvider.installCli")(
    function* (hooks) {
      yield* hooks.onPhase("installing", "Installing Fly CLI...");
      const env = getEnv();
      const commandSpec =
        platform === "win32"
          ? {
              command: "powershell.exe",
              args: [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "iwr https://fly.io/install.ps1 -useb | iex",
              ],
            }
          : {
              command: "/bin/sh",
              args: ["-c", FLY_INSTALL_COMMAND_POSIX],
            };

      const result = yield* Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(commandSpec.command, commandSpec.args, {
            env,
            extendEnv: false,
            stdin: "ignore",
            cwd: home,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [collectUint8StreamText({ stream: child.all, maxBytes: 64 * 1024 }), child.exitCode],
          { concurrency: "unbounded" },
        );
        return { exitCode: Number(exitCode), output: output.text };
      }).pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: "5 minutes",
          orElse: () => Effect.fail(flyError("installCli", "The Fly CLI installer timed out.")),
        }),
        Effect.catchIf(
          (cause) => !isCloudMachineOperationError(cause),
          (cause) =>
            Effect.fail(flyError("installCli", "Failed to run the Fly CLI installer.", cause)),
        ),
      );

      if (result.exitCode !== 0) {
        return yield* flyError(
          "installCli",
          "Fly CLI installation failed. You can also install it manually in your terminal.",
          result.output,
        );
      }

      if (Option.isSome(commandCache)) {
        commandCache.value.clear();
      }

      yield* hooks.onPhase("verifying", "Verifying Fly CLI installation...");
      const auth = yield* checkAuth;
      if (!auth.cliInstalled) {
        return yield* flyError(
          "installCli",
          "The Fly CLI installer finished, but T3 Code could not find `flyctl`.",
        );
      }
      return auth;
    },
  );

  const login: CloudProvider["login"] = Effect.fn("FlyProvider.login")(function* (hooks) {
    const { executablePath, env } = yield* requireFlyBinary("login");
    // Suppress local browser spawning so remote/headless hosts surface the Fly URL to the client UI.
    const loginEnv: NodeJS.ProcessEnv = {
      ...env,
      BROWSER: "true",
      DISPLAY: "",
      WAYLAND_DISPLAY: "",
    };
    const spawn = yield* resolveSpawnCommand(executablePath, ["auth", "login"], { env: loginEnv });

    const exitCode = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(spawn.command, spawn.args, {
          env: loginEnv,
          extendEnv: false,
          shell: spawn.shell,
          stdin: "ignore",
          cwd: home,
          forceKillAfter: "3 seconds",
        }),
      );

      let emittedUrl = false;
      let buffer = "";
      const consumeOutput = child.all.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            if (emittedUrl) return;
            buffer = (buffer + chunk).slice(-8_192);
            const url = extractFlyLoginUrl(buffer);
            if (url !== null) {
              emittedUrl = true;
              yield* hooks.onAuthorizationUrl(url);
            }
          }),
        ),
      );

      const [, code] = yield* Effect.all([consumeOutput, child.exitCode], {
        concurrency: "unbounded",
      });
      return Number(code);
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "5 minutes",
        orElse: () => Effect.fail(flyError("login", "Fly.io sign-in timed out.")),
      }),
      Effect.catchIf(
        (cause) => !isCloudMachineOperationError(cause),
        (cause) => Effect.fail(flyError("login", "Failed to complete Fly.io sign-in.", cause)),
      ),
    );

    if (exitCode !== 0) {
      return yield* flyError("login", "Fly.io sign-in did not complete.");
    }

    const auth = yield* checkAuth;
    if (!auth.authenticated) {
      return yield* flyError(
        "login",
        "Fly.io sign-in exited cleanly, but no active Fly.io account was detected.",
      );
    }
    return auth;
  });

  const listMachinesForApp = Effect.fn("FlyProvider.listMachinesForApp")(function* (
    appName: string,
  ) {
    const [machinesResult, volumesResult] = yield* Effect.all(
      [
        runFly("list", ["machine", "list", "--app", appName, "--json"], { timeout: "20 seconds" }),
        runFly("list", ["volumes", "list", "--app", appName, "--json"], {
          timeout: "20 seconds",
        }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "[]", stderr: "" }))),
      ],
      { concurrency: 2 },
    );

    if (machinesResult.exitCode !== 0) {
      return [] as ReadonlyArray<CloudMachineSummary>;
    }

    const rawMachines = Option.getOrElse(
      decodeFlyMachinesJson(machinesResult.stdout.trim()),
      () => [],
    );
    const rawVolumes = Option.getOrElse(
      decodeFlyVolumesJson(volumesResult.stdout.trim()),
      () => [],
    );

    const summaries: Array<CloudMachineSummary> = [];
    for (const rawMachine of rawMachines) {
      const normalized = normalizeFlyMachineState(rawMachine.state);
      // Only probe started machines so Fly Proxy's auto_start_machines never wakes stopped VMs.
      const envDescriptor =
        normalized === "started"
          ? yield* probeEnvironmentDescriptor(`https://${appName}.fly.dev`, "2 seconds")
          : Option.none();
      summaries.push(
        mapFlyMachineSummary({
          appName,
          rawMachine,
          volumes: rawVolumes,
          environmentId: Option.isSome(envDescriptor) ? envDescriptor.value.environmentId : null,
        }),
      );
    }
    return summaries;
  });

  const list: CloudProvider["list"] = Effect.gen(function* () {
    const appsResult = yield* runFly("list", ["apps", "list", "--json"], { timeout: "25 seconds" });
    if (appsResult.exitCode !== 0) {
      return yield* flyError(
        "list",
        "Could not list Fly.io apps. Check that you are signed into Fly.io.",
        appsResult.stderr,
      );
    }
    const rawApps = Option.getOrElse(decodeFlyAppsJson(appsResult.stdout.trim()), () => []);
    const managedAppNames = rawApps
      .map((app) => ({
        name: (app.Name ?? app.name ?? "").trim(),
        status: (app.Status ?? app.status ?? "").toLowerCase(),
      }))
      .filter((app) => app.name.startsWith(FLY_APP_NAME_PREFIX) && app.status !== "deleted")
      .map((app) => app.name);

    const nested = yield* Effect.forEach(managedAppNames, listMachinesForApp, { concurrency: 4 });
    return nested.flat();
  }).pipe(Effect.withSpan("FlyProvider.list"));

  const pair: CloudProvider["pair"] = Effect.fn("FlyProvider.pair")(function* (ref) {
    yield* assertSafeFlyRef(ref, "pair");
    const appUrl = `https://${ref.appName}.fly.dev`;
    const execResult = yield* runFly(
      "pair",
      [
        "machine",
        "exec",
        ref.machineId,
        "t3 auth pairing create --json",
        "--app",
        ref.appName,
        "--timeout",
        "30",
      ],
      { timeout: "45 seconds" },
    );
    if (execResult.exitCode !== 0) {
      return yield* flyError(
        "pair",
        "Could not mint a pairing token on the Fly.io machine. Make sure the machine is running.",
        execResult.stderr,
      );
    }
    const parsed = parseFlyPairingCredential(execResult.stdout);
    if (parsed === null) {
      return yield* flyError(
        "pair",
        "The Fly.io machine did not return a valid pairing credential.",
        execResult.stdout,
      );
    }
    const envDescriptor = yield* probeEnvironmentDescriptor(appUrl, "5 seconds");
    return {
      host: appUrl,
      pairingCode: parsed.credential,
      environmentId: Option.isSome(envDescriptor) ? envDescriptor.value.environmentId : null,
      label: Option.isSome(envDescriptor) ? envDescriptor.value.label : ref.appName,
    } satisfies CloudMachinePairingInfo;
  });

  const start: CloudProvider["start"] = Effect.fn("FlyProvider.start")(function* (ref) {
    yield* assertSafeFlyRef(ref, "start");
    const res = yield* runFly("start", ["machine", "start", ref.machineId, "--app", ref.appName], {
      timeout: "60 seconds",
    });
    if (res.exitCode !== 0) {
      return yield* flyError("start", "Failed to start the Fly.io machine.", res.stderr);
    }
    const machines = yield* listMachinesForApp(ref.appName);
    const updated = machines.find((m) => m.id === ref.machineId);
    if (!updated) {
      return yield* flyError(
        "start",
        "Started the Fly.io machine, but could not reload its state.",
      );
    }
    return updated;
  });

  const stop: CloudProvider["stop"] = Effect.fn("FlyProvider.stop")(function* (ref) {
    yield* assertSafeFlyRef(ref, "stop");
    const res = yield* runFly("stop", ["machine", "stop", ref.machineId, "--app", ref.appName], {
      timeout: "60 seconds",
    });
    if (res.exitCode !== 0) {
      return yield* flyError("stop", "Failed to stop the Fly.io machine.", res.stderr);
    }
    const machines = yield* listMachinesForApp(ref.appName);
    const updated = machines.find((m) => m.id === ref.machineId);
    if (!updated) {
      return yield* flyError("stop", "Stopped the Fly.io machine, but could not reload its state.");
    }
    return updated;
  });

  const destroy: CloudProvider["destroy"] = Effect.fn("FlyProvider.destroy")(function* (ref) {
    yield* assertSafeFlyRef(ref, "destroy");
    const res = yield* runFly("destroy", ["apps", "destroy", ref.appName, "--yes"], {
      timeout: "60 seconds",
    });
    if (res.exitCode !== 0) {
      return yield* flyError("destroy", "Failed to destroy the Fly.io app.", res.stderr);
    }
  });

  const provision: CloudProvider["provision"] = Effect.fn("FlyProvider.provision")(function* (
    input: CloudMachineProvisionInput,
    hooks,
  ) {
    const preset = FLY_PRESETS.find((item) => item.id === input.presetId);
    if (!preset) {
      return yield* flyError("provision", "Unknown Fly.io machine size preset.");
    }
    if (!FLY_REGION_PATTERN.test(input.region)) {
      return yield* flyError("provision", "Invalid Fly.io region code.");
    }

    const uuid = yield* random.uuidV4();
    const appName = sanitizeFlyAppName(input.name, uuid.replaceAll("-", "").slice(0, 6));
    const displayName = input.name?.trim() || appName;

    yield* hooks.onProgress("creating_app", `Creating Fly.io app ${appName}...`);
    const orgsResult = yield* runFly("provision", ["orgs", "list", "--json"], {
      timeout: "20 seconds",
    }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
    const org = orgsResult.exitCode === 0 ? parseFlyDefaultOrg(orgsResult.stdout) : "personal";

    const createAppResult = yield* runFly("provision", ["apps", "create", appName, "--org", org], {
      timeout: "30 seconds",
    });
    if (createAppResult.exitCode !== 0) {
      return yield* flyError(
        "provision",
        `Could not create Fly.io app "${appName}". Check your Fly.io billing and limits.`,
        createAppResult.stderr,
      );
    }

    const cleanupApp = runFly("provision", ["apps", "destroy", appName, "--yes"], {
      timeout: "30 seconds",
    }).pipe(Effect.ignore);

    yield* hooks.onProgress(
      "creating_volume",
      `Creating ${input.diskSizeGb} GB persistent home volume in ${input.region}...`,
    );
    const volumeResult = yield* runFly(
      "provision",
      [
        "volumes",
        "create",
        FLY_VOLUME_NAME,
        "--app",
        appName,
        "--region",
        input.region,
        "--size",
        String(input.diskSizeGb),
        "--yes",
      ],
      { timeout: "60 seconds" },
    );
    if (volumeResult.exitCode !== 0) {
      yield* cleanupApp;
      return yield* flyError(
        "provision",
        "Failed to create the persistent home volume on Fly.io.",
        volumeResult.stderr,
      );
    }

    yield* hooks.onProgress(
      "deploying",
      input.image
        ? `Deploying ${input.image} to Fly.io...`
        : "Building and deploying remote agent image on Fly.io (no local Docker required)...",
    );

    const flyToml = renderFlyToml({
      appName,
      displayName,
      region: input.region,
      preset,
      diskSizeGb: input.diskSizeGb,
      autoStop: input.autoStop,
    });

    const deployResult = yield* Effect.gen(function* () {
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-fly-deploy-",
      });
      const configPath = path.join(tempDir, "fly.toml");
      yield* fileSystem.writeFileString(configPath, flyToml);

      const deployArgs = [
        "deploy",
        "--app",
        appName,
        "--config",
        configPath,
        "--yes",
        "--ha=false",
      ];

      if (input.image) {
        deployArgs.push("--image", input.image);
      } else {
        const dockerfilePath = path.join(tempDir, "Dockerfile");
        const entrypointPath = path.join(tempDir, "entrypoint.sh");
        yield* fileSystem.writeFileString(dockerfilePath, REMOTE_AGENT_DOCKERFILE);
        yield* fileSystem.writeFileString(entrypointPath, REMOTE_AGENT_ENTRYPOINT);
        deployArgs.push("--remote-only", "--dockerfile", dockerfilePath);
      }

      return yield* runFly("provision", deployArgs, {
        cwd: tempDir,
        timeout: "15 minutes",
        maxBytes: 512 * 1024,
      });
    }).pipe(
      Effect.scoped,
      Effect.catchIf(
        (cause) => !isCloudMachineOperationError(cause),
        (cause) =>
          Effect.fail(flyError("provision", "Failed to prepare Fly.io deployment files.", cause)),
      ),
    );

    if (deployResult.exitCode !== 0) {
      yield* cleanupApp;
      return yield* flyError(
        "provision",
        "Fly.io deployment failed. Check your Fly.io builder/billing status and try again.",
        deployResult.stderr || deployResult.stdout,
      );
    }

    yield* hooks.onProgress(
      "waiting_ready",
      `Waiting for T3 Code on https://${appName}.fly.dev...`,
    );
    const appUrl = `https://${appName}.fly.dev`;
    const envDescriptor = yield* probeEnvironmentDescriptor(appUrl, "5 seconds").pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
      Effect.orElseSucceed(() => null),
    );

    const machines = yield* listMachinesForApp(appName);
    const machine = machines[0];
    if (!machine) {
      return yield* flyError(
        "provision",
        "Deployment completed, but Fly.io did not report a running machine.",
      );
    }

    yield* hooks.onProgress("pairing", "Minting one-time pairing token...");
    const pairing = yield* pair({ machineId: machine.id, appName });

    const finalMachine: CloudMachineSummary = {
      ...machine,
      name: displayName,
      environmentId: envDescriptor?.environmentId ?? pairing.environmentId ?? machine.environmentId,
    };
    const finalPairing: CloudMachinePairingInfo = {
      ...pairing,
      environmentId: finalMachine.environmentId,
      label: displayName,
    };

    return {
      machine: finalMachine,
      pairing: finalPairing,
    };
  });

  return {
    descriptor,
    checkAuth,
    installCli,
    login,
    provision,
    list,
    pair,
    start,
    stop,
    destroy,
  } satisfies CloudProvider;
});
