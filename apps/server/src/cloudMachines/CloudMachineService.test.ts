import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  type CloudMachineAuthStatus,
  type CloudMachineLoginState,
  type CloudMachinePairingInfo,
  type CloudMachineProvisionState,
  type CloudMachineSummary,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import * as CloudMachineService from "./CloudMachineService.ts";
import type { CloudProvider } from "./CloudProvider.ts";
import { flyProviderDescriptor } from "./FlyProvider.ts";

const sampleMachine: CloudMachineSummary = {
  id: "mach-1",
  providerId: "fly",
  appName: "t3-remote-dev-abc123",
  name: "Dev Box",
  state: "started",
  region: "iad",
  cpus: 2,
  memoryMb: 2048,
  diskSizeGb: 10,
  autoStop: true,
  url: "https://t3-remote-dev-abc123.fly.dev",
  environmentId: EnvironmentId.make("env-remote-1"),
  createdAt: "2026-10-01T12:00:00.000Z",
};

const samplePairing: CloudMachinePairingInfo = {
  host: "https://t3-remote-dev-abc123.fly.dev",
  pairingCode: "one-time-secret-token",
  environmentId: EnvironmentId.make("env-remote-1"),
  label: "Dev Box",
};

const sampleAuth: CloudMachineAuthStatus = {
  providerId: "fly",
  cliInstalled: true,
  cliVersion: "0.3.120",
  authenticated: true,
  accountEmail: "dev@example.com",
  detail: null,
};

function makeFakeProvider(overrides: Partial<CloudProvider> = {}): CloudProvider {
  return {
    descriptor: flyProviderDescriptor("darwin"),
    checkAuth: Effect.succeed(sampleAuth),
    installCli: () => Effect.succeed(sampleAuth),
    login: () => Effect.succeed(sampleAuth),
    provision: () => Effect.succeed({ machine: sampleMachine, pairing: samplePairing }),
    list: Effect.succeed([sampleMachine]),
    pair: () => Effect.succeed(samplePairing),
    start: () => Effect.succeed({ ...sampleMachine, state: "started" }),
    stop: () => Effect.succeed({ ...sampleMachine, state: "stopped" }),
    destroy: () => Effect.void,
    ...overrides,
  };
}

describe("CloudMachineService", () => {
  it.effect("scopes login authorizationUrl and flowId to the owning session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const loginFinish = yield* Deferred.make<void>();
        const urlPublished = yield* Deferred.make<void>();
        const provider = makeFakeProvider({
          login: ({ onAuthorizationUrl }) =>
            Effect.gen(function* () {
              yield* onAuthorizationUrl("https://fly.io/app/auth/cli/secret-flow");
              yield* Deferred.succeed(urlPublished, undefined);
              yield* Deferred.await(loginFinish);
              return sampleAuth;
            }),
        });

        const service = yield* CloudMachineService.makeFromProviders([provider]).pipe(
          Effect.provide(NodeCrypto.layer),
        );
        const started = yield* service.loginStart("fly", "session-owner");
        expect(started.phase).toBe("starting");
        expect(started.flowId).not.toBeNull();

        yield* Deferred.await(urlPublished);

        const ownerSnapshot = yield* service
          .loginSubscribe("fly", "session-owner")
          .pipe(Stream.take(1), Stream.runCollect);
        const otherSnapshot = yield* service
          .loginSubscribe("fly", "session-other")
          .pipe(Stream.take(1), Stream.runCollect);

        const ownerState: CloudMachineLoginState = ownerSnapshot[0]!;
        const otherState: CloudMachineLoginState = otherSnapshot[0]!;

        expect(ownerState.phase).toBe("waiting");
        expect(ownerState.authorizationUrl).toBe("https://fly.io/app/auth/cli/secret-flow");
        expect(ownerState.flowId).toBe(started.flowId);

        expect(otherState.phase).toBe("waiting");
        expect(otherState.authorizationUrl).toBeNull();
        expect(otherState.flowId).toBeNull();

        yield* Deferred.succeed(loginFinish, undefined);
      }),
    ),
  );

  it.effect("scopes provisioning pairing credentials to the owning session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const allowComplete = yield* Deferred.make<void>();
        const deployingSeen = yield* Deferred.make<void>();
        const provider = makeFakeProvider({
          provision: (_input, { onProgress }) =>
            Effect.gen(function* () {
              yield* onProgress("deploying", "Deploying remotely...");
              yield* Deferred.succeed(deployingSeen, undefined);
              yield* Deferred.await(allowComplete);
              return { machine: sampleMachine, pairing: samplePairing };
            }),
        });

        const service = yield* CloudMachineService.makeFromProviders([provider]).pipe(
          Effect.provide(NodeCrypto.layer),
        );
        const started = yield* service.provisionStart(
          {
            providerId: "fly",
            region: "iad",
            presetId: "standard",
            diskSizeGb: 10,
            autoStop: true,
          },
          "session-owner",
        );
        expect(started.operationId).not.toBeNull();

        yield* Deferred.await(deployingSeen);

        const ownerDoneFiber = yield* service.provisionSubscribe("fly", "session-owner").pipe(
          Stream.filter((state) => state.phase === "succeeded"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );

        yield* Deferred.succeed(allowComplete, undefined);
        const ownerDone = yield* Fiber.join(ownerDoneFiber);
        const ownerState: CloudMachineProvisionState = ownerDone[0]!;

        expect(ownerState.phase).toBe("succeeded");
        expect(ownerState.machine?.id).toBe("mach-1");
        expect(ownerState.pairing?.pairingCode).toBe("one-time-secret-token");

        const replayedOwnerSnapshot = yield* service
          .provisionSubscribe("fly", "session-owner")
          .pipe(Stream.take(1), Stream.runCollect);
        expect(replayedOwnerSnapshot[0]?.phase).toBe("succeeded");
        expect(replayedOwnerSnapshot[0]?.pairing).toBeNull();

        const otherSnapshot = yield* service
          .provisionSubscribe("fly", "session-other")
          .pipe(Stream.take(1), Stream.runCollect);
        const otherState: CloudMachineProvisionState = otherSnapshot[0]!;

        expect(otherState.phase).toBe("succeeded");
        expect(otherState.machine?.id).toBe("mach-1");
        expect(otherState.pairing).toBeNull();
        expect(otherState.operationId).toBeNull();
      }),
    ),
  );

  it.effect("delegates list, start, stop, pair, and destroy to the registered provider", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let destroyedApp: string | null = null;
        const service = yield* CloudMachineService.makeFromProviders([
          makeFakeProvider({
            destroy: (ref) =>
              Effect.sync(() => {
                destroyedApp = ref.appName;
              }),
          }),
        ]).pipe(Effect.provide(NodeCrypto.layer));

        const providers = yield* service.listProviders;
        expect(providers.providers.map((p) => p.id)).toEqual(["fly"]);

        const listed = yield* service.list("fly");
        expect(listed.machines).toHaveLength(1);

        const stopped = yield* service.stop({
          providerId: "fly",
          machineId: "mach-1",
          appName: sampleMachine.appName,
        });
        expect(stopped.state).toBe("stopped");

        const started = yield* service.start({
          providerId: "fly",
          machineId: "mach-1",
          appName: sampleMachine.appName,
        });
        expect(started.state).toBe("started");

        const pairing = yield* service.pair({
          providerId: "fly",
          machineId: "mach-1",
          appName: sampleMachine.appName,
        });
        expect(pairing.pairingCode).toBe("one-time-secret-token");

        const destroyed = yield* service.destroy({
          providerId: "fly",
          machineId: "mach-1",
          appName: sampleMachine.appName,
        });
        expect(destroyed.destroyed).toBe(true);
        expect(destroyedApp).toBe(sampleMachine.appName);
      }),
    ),
  );
});
