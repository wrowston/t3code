import {
  CloudMachineOperationError,
  type CloudMachineAuthStatus,
  type CloudMachineCliInstallState,
  type CloudMachineDestroyResult,
  type CloudMachineListResult,
  type CloudMachineLoginState,
  type CloudMachinePairingInfo,
  type CloudMachineProviderId,
  type CloudMachineProvidersResult,
  type CloudMachineProvisionInput,
  type CloudMachineProvisionState,
  type CloudMachineRefInput,
  type CloudMachineSummary,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { CloudProvider } from "./CloudProvider.ts";
import { makeFlyProvider } from "./FlyProvider.ts";

interface ScopedLoginSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: CloudMachineLoginState;
}

interface ScopedProvisionSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: CloudMachineProvisionState;
}

function projectLoginStateForSession(
  snapshot: ScopedLoginSnapshot,
  sessionId: string,
): CloudMachineLoginState {
  if (snapshot.ownerSessionId === null || snapshot.ownerSessionId === sessionId) {
    return snapshot.state;
  }
  return {
    ...snapshot.state,
    flowId: null,
    authorizationUrl: null,
  };
}

function projectProvisionStateForSession(
  snapshot: ScopedProvisionSnapshot,
  sessionId: string,
): CloudMachineProvisionState {
  if (snapshot.ownerSessionId === null || snapshot.ownerSessionId === sessionId) {
    return snapshot.state;
  }
  return {
    ...snapshot.state,
    operationId: null,
    pairing: null,
  };
}

function idleInstallState(providerId: CloudMachineProviderId): CloudMachineCliInstallState {
  return {
    providerId,
    operationId: null,
    phase: "idle",
    message: null,
  };
}

function idleLoginState(providerId: CloudMachineProviderId): CloudMachineLoginState {
  return {
    providerId,
    flowId: null,
    phase: "idle",
    authorizationUrl: null,
    message: null,
  };
}

function idleProvisionState(providerId: CloudMachineProviderId): CloudMachineProvisionState {
  return {
    providerId,
    operationId: null,
    phase: "idle",
    message: null,
    machine: null,
    pairing: null,
  };
}

const isCloudMachineOperationError = Schema.is(CloudMachineOperationError);

function failureDetail(cause: Cause.Cause<CloudMachineOperationError>, fallback: string): string {
  const squashed = Cause.squash(cause);
  if (isCloudMachineOperationError(squashed)) {
    return squashed.detail;
  }
  return fallback;
}

export class CloudMachineService extends Context.Service<
  CloudMachineService,
  {
    readonly listProviders: Effect.Effect<CloudMachineProvidersResult>;
    readonly checkAuth: (
      providerId: CloudMachineProviderId,
    ) => Effect.Effect<CloudMachineAuthStatus, CloudMachineOperationError>;
    readonly installCliStart: (
      providerId: CloudMachineProviderId,
    ) => Effect.Effect<CloudMachineCliInstallState, CloudMachineOperationError>;
    readonly installCliCancel: (
      providerId: CloudMachineProviderId,
      operationId: string,
    ) => Effect.Effect<CloudMachineCliInstallState, CloudMachineOperationError>;
    readonly installCliSubscribe: (
      providerId: CloudMachineProviderId,
    ) => Stream.Stream<CloudMachineCliInstallState, CloudMachineOperationError>;
    readonly loginStart: (
      providerId: CloudMachineProviderId,
      ownerSessionId: string,
    ) => Effect.Effect<CloudMachineLoginState, CloudMachineOperationError>;
    readonly loginCancel: (
      providerId: CloudMachineProviderId,
      flowId: string,
      ownerSessionId: string,
    ) => Effect.Effect<CloudMachineLoginState, CloudMachineOperationError>;
    readonly loginSubscribe: (
      providerId: CloudMachineProviderId,
      sessionId: string,
    ) => Stream.Stream<CloudMachineLoginState, CloudMachineOperationError>;
    readonly list: (
      providerId: CloudMachineProviderId,
    ) => Effect.Effect<CloudMachineListResult, CloudMachineOperationError>;
    readonly provisionStart: (
      input: CloudMachineProvisionInput,
      ownerSessionId: string,
    ) => Effect.Effect<CloudMachineProvisionState, CloudMachineOperationError>;
    readonly provisionCancel: (
      providerId: CloudMachineProviderId,
      operationId: string,
      ownerSessionId: string,
    ) => Effect.Effect<CloudMachineProvisionState, CloudMachineOperationError>;
    readonly provisionSubscribe: (
      providerId: CloudMachineProviderId,
      sessionId: string,
    ) => Stream.Stream<CloudMachineProvisionState, CloudMachineOperationError>;
    readonly pair: (
      input: CloudMachineRefInput,
    ) => Effect.Effect<CloudMachinePairingInfo, CloudMachineOperationError>;
    readonly start: (
      input: CloudMachineRefInput,
    ) => Effect.Effect<CloudMachineSummary, CloudMachineOperationError>;
    readonly stop: (
      input: CloudMachineRefInput,
    ) => Effect.Effect<CloudMachineSummary, CloudMachineOperationError>;
    readonly destroy: (
      input: CloudMachineRefInput,
    ) => Effect.Effect<CloudMachineDestroyResult, CloudMachineOperationError>;
  }
>()("t3/cloudMachines/CloudMachineService") {}

export const makeFromProviders = Effect.fn("CloudMachineService.makeFromProviders")(function* (
  providersList: ReadonlyArray<CloudProvider>,
) {
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const gate = yield* Semaphore.make(1);

  const providers = new Map<CloudMachineProviderId, CloudProvider>();
  const installRefs = new Map<
    CloudMachineProviderId,
    SubscriptionRef.SubscriptionRef<CloudMachineCliInstallState>
  >();
  const loginRefs = new Map<
    CloudMachineProviderId,
    SubscriptionRef.SubscriptionRef<ScopedLoginSnapshot>
  >();
  const provisionRefs = new Map<
    CloudMachineProviderId,
    SubscriptionRef.SubscriptionRef<ScopedProvisionSnapshot>
  >();

  const runningInstalls = new Map<
    CloudMachineProviderId,
    { readonly operationId: string; readonly fiber: Fiber.Fiber<void> }
  >();
  const runningLogins = new Map<
    CloudMachineProviderId,
    {
      readonly flowId: string;
      readonly ownerSessionId: string;
      readonly fiber: Fiber.Fiber<void>;
    }
  >();
  const runningProvisions = new Map<
    CloudMachineProviderId,
    {
      readonly operationId: string;
      readonly ownerSessionId: string;
      readonly fiber: Fiber.Fiber<void>;
    }
  >();

  for (const provider of providersList) {
    const id = provider.descriptor.id;
    providers.set(id, provider);
    installRefs.set(id, yield* SubscriptionRef.make(idleInstallState(id)));
    loginRefs.set(
      id,
      yield* SubscriptionRef.make<ScopedLoginSnapshot>({
        ownerSessionId: null,
        state: idleLoginState(id),
      }),
    );
    provisionRefs.set(
      id,
      yield* SubscriptionRef.make<ScopedProvisionSnapshot>({
        ownerSessionId: null,
        state: idleProvisionState(id),
      }),
    );
  }

  const getProvider = (providerId: CloudMachineProviderId, operation: string) => {
    const provider = providers.get(providerId);
    if (!provider) {
      return Effect.fail(
        new CloudMachineOperationError({
          providerId,
          operation,
          detail: "Cloud machine provider is not available on this server.",
        }),
      );
    }
    return Effect.succeed(provider);
  };

  const listProviders: Effect.Effect<CloudMachineProvidersResult> = Effect.succeed({
    providers: providersList.map((provider) => provider.descriptor),
  });

  const checkAuth = Effect.fn("CloudMachineService.checkAuth")(function* (
    providerId: CloudMachineProviderId,
  ) {
    const provider = yield* getProvider(providerId, "checkAuth");
    return yield* provider.checkAuth;
  });

  const installCliStart = Effect.fn("CloudMachineService.installCliStart")(function* (
    providerId: CloudMachineProviderId,
  ) {
    const provider = yield* getProvider(providerId, "installCli");
    if (!provider.installCli) {
      return yield* new CloudMachineOperationError({
        providerId,
        operation: "installCli",
        detail: `${provider.descriptor.displayName} CLI installation is not supported automatically.`,
      });
    }
    const installFn = provider.installCli;
    const ref = installRefs.get(providerId)!;

    return yield* gate.withPermit(
      Effect.gen(function* () {
        if (runningInstalls.has(providerId)) {
          return yield* SubscriptionRef.get(ref);
        }
        const operationId = yield* random.uuidV4();
        const initial: CloudMachineCliInstallState = {
          providerId,
          operationId,
          phase: "installing",
          message: `Installing ${provider.descriptor.displayName} CLI...`,
        };
        yield* SubscriptionRef.set(ref, initial);

        const task = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            installFn({
              onPhase: (phase, message) =>
                SubscriptionRef.set(ref, {
                  providerId,
                  operationId,
                  phase,
                  message,
                }),
            }),
          );
          if (Exit.isSuccess(exit)) {
            yield* SubscriptionRef.set(ref, {
              providerId,
              operationId,
              phase: "succeeded",
              message: `${provider.descriptor.displayName} CLI installed.`,
            });
          } else if (Cause.hasInterruptsOnly(exit.cause)) {
            yield* SubscriptionRef.set(ref, {
              providerId,
              operationId,
              phase: "cancelled",
              message: "Installation cancelled.",
            });
          } else {
            yield* SubscriptionRef.set(ref, {
              providerId,
              operationId,
              phase: "failed",
              message: failureDetail(exit.cause, "CLI installation failed."),
            });
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const current = runningInstalls.get(providerId);
              if (current?.operationId === operationId) {
                runningInstalls.delete(providerId);
              }
            }),
          ),
        );

        const fiber = yield* Effect.forkIn(task, serviceScope);
        runningInstalls.set(providerId, { operationId, fiber });
        return initial;
      }),
    );
  });

  const installCliCancel = Effect.fn("CloudMachineService.installCliCancel")(function* (
    providerId: CloudMachineProviderId,
    operationId: string,
  ) {
    yield* getProvider(providerId, "installCliCancel");
    const ref = installRefs.get(providerId)!;
    const active = runningInstalls.get(providerId);
    if (active && active.operationId === operationId) {
      runningInstalls.delete(providerId);
      yield* Fiber.interrupt(active.fiber);
      const cancelled: CloudMachineCliInstallState = {
        providerId,
        operationId,
        phase: "cancelled",
        message: "Installation cancelled.",
      };
      yield* SubscriptionRef.set(ref, cancelled);
      return cancelled;
    }
    return yield* SubscriptionRef.get(ref);
  });

  const installCliSubscribe = (providerId: CloudMachineProviderId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* getProvider(providerId, "installCliSubscribe");
        const ref = installRefs.get(providerId)!;
        return SubscriptionRef.changes(ref);
      }),
    );

  const loginStart = Effect.fn("CloudMachineService.loginStart")(function* (
    providerId: CloudMachineProviderId,
    ownerSessionId: string,
  ) {
    const provider = yield* getProvider(providerId, "login");
    const ref = loginRefs.get(providerId)!;

    return yield* gate.withPermit(
      Effect.gen(function* () {
        const existing = runningLogins.get(providerId);
        if (existing) {
          const snapshot = yield* SubscriptionRef.get(ref);
          return projectLoginStateForSession(snapshot, ownerSessionId);
        }

        const flowId = yield* random.uuidV4();
        const initial: CloudMachineLoginState = {
          providerId,
          flowId,
          phase: "starting",
          authorizationUrl: null,
          message: `Starting ${provider.descriptor.displayName} sign-in...`,
        };
        yield* SubscriptionRef.set(ref, { ownerSessionId, state: initial });

        const task = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            provider.login({
              onAuthorizationUrl: (url) =>
                SubscriptionRef.set(ref, {
                  ownerSessionId,
                  state: {
                    providerId,
                    flowId,
                    phase: "waiting",
                    authorizationUrl: url,
                    message: `Complete sign-in in your browser for ${provider.descriptor.displayName}.`,
                  },
                }),
            }),
          );
          if (Exit.isSuccess(exit)) {
            yield* SubscriptionRef.set(ref, {
              ownerSessionId: null,
              state: {
                providerId,
                flowId,
                phase: "succeeded",
                authorizationUrl: null,
                message: exit.value.accountEmail
                  ? `Signed in as ${exit.value.accountEmail}.`
                  : `Signed in to ${provider.descriptor.displayName}.`,
              },
            });
          } else if (Cause.hasInterruptsOnly(exit.cause)) {
            yield* SubscriptionRef.set(ref, {
              ownerSessionId: null,
              state: {
                providerId,
                flowId,
                phase: "cancelled",
                authorizationUrl: null,
                message: "Sign-in cancelled.",
              },
            });
          } else {
            yield* SubscriptionRef.set(ref, {
              ownerSessionId: null,
              state: {
                providerId,
                flowId,
                phase: "failed",
                authorizationUrl: null,
                message: failureDetail(exit.cause, "Sign-in failed."),
              },
            });
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const current = runningLogins.get(providerId);
              if (current?.flowId === flowId) {
                runningLogins.delete(providerId);
              }
            }),
          ),
        );

        const fiber = yield* Effect.forkIn(task, serviceScope);
        runningLogins.set(providerId, { flowId, ownerSessionId, fiber });
        return initial;
      }),
    );
  });

  const loginCancel = Effect.fn("CloudMachineService.loginCancel")(function* (
    providerId: CloudMachineProviderId,
    flowId: string,
    ownerSessionId: string,
  ) {
    yield* getProvider(providerId, "loginCancel");
    const ref = loginRefs.get(providerId)!;
    const active = runningLogins.get(providerId);
    if (active && active.flowId === flowId && active.ownerSessionId === ownerSessionId) {
      runningLogins.delete(providerId);
      yield* Fiber.interrupt(active.fiber);
      const cancelled: CloudMachineLoginState = {
        providerId,
        flowId,
        phase: "cancelled",
        authorizationUrl: null,
        message: "Sign-in cancelled.",
      };
      yield* SubscriptionRef.set(ref, { ownerSessionId: null, state: cancelled });
      return cancelled;
    }
    const snapshot = yield* SubscriptionRef.get(ref);
    return projectLoginStateForSession(snapshot, ownerSessionId);
  });

  const loginSubscribe = (providerId: CloudMachineProviderId, sessionId: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* getProvider(providerId, "loginSubscribe");
        const ref = loginRefs.get(providerId)!;
        return SubscriptionRef.changes(ref).pipe(
          Stream.map((snapshot) => projectLoginStateForSession(snapshot, sessionId)),
        );
      }),
    );

  const list = Effect.fn("CloudMachineService.list")(function* (
    providerId: CloudMachineProviderId,
  ) {
    const provider = yield* getProvider(providerId, "list");
    const machines = yield* provider.list;
    return { providerId, machines } satisfies CloudMachineListResult;
  });

  const provisionStart = Effect.fn("CloudMachineService.provisionStart")(function* (
    input: CloudMachineProvisionInput,
    ownerSessionId: string,
  ) {
    const providerId = input.providerId;
    const provider = yield* getProvider(providerId, "provision");
    const ref = provisionRefs.get(providerId)!;

    return yield* gate.withPermit(
      Effect.gen(function* () {
        if (runningProvisions.has(providerId)) {
          const snapshot = yield* SubscriptionRef.get(ref);
          return projectProvisionStateForSession(snapshot, ownerSessionId);
        }

        const operationId = yield* random.uuidV4();
        const initial: CloudMachineProvisionState = {
          providerId,
          operationId,
          phase: "creating_app",
          message: "Preparing cloud machine...",
          machine: null,
          pairing: null,
        };
        yield* SubscriptionRef.set(ref, { ownerSessionId, state: initial });

        const task = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            provider.provision(input, {
              onProgress: (phase, message) =>
                SubscriptionRef.set(ref, {
                  ownerSessionId,
                  state: {
                    providerId,
                    operationId,
                    phase,
                    message,
                    machine: null,
                    pairing: null,
                  },
                }),
            }),
          );
          if (Exit.isSuccess(exit)) {
            yield* SubscriptionRef.set(ref, {
              ownerSessionId,
              state: {
                providerId,
                operationId,
                phase: "succeeded",
                message: `Cloud machine "${exit.value.machine.name}" is ready.`,
                machine: exit.value.machine,
                pairing: exit.value.pairing,
              },
            });
          } else if (Cause.hasInterruptsOnly(exit.cause)) {
            yield* SubscriptionRef.set(ref, {
              ownerSessionId: null,
              state: {
                providerId,
                operationId,
                phase: "cancelled",
                message: "Provisioning cancelled.",
                machine: null,
                pairing: null,
              },
            });
          } else {
            yield* SubscriptionRef.set(ref, {
              ownerSessionId: null,
              state: {
                providerId,
                operationId,
                phase: "failed",
                message: failureDetail(exit.cause, "Cloud machine provisioning failed."),
                machine: null,
                pairing: null,
              },
            });
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const current = runningProvisions.get(providerId);
              if (current?.operationId === operationId) {
                runningProvisions.delete(providerId);
              }
            }),
          ),
        );

        const fiber = yield* Effect.forkIn(task, serviceScope);
        runningProvisions.set(providerId, { operationId, ownerSessionId, fiber });
        return initial;
      }),
    );
  });

  const provisionCancel = Effect.fn("CloudMachineService.provisionCancel")(function* (
    providerId: CloudMachineProviderId,
    operationId: string,
    ownerSessionId: string,
  ) {
    yield* getProvider(providerId, "provisionCancel");
    const ref = provisionRefs.get(providerId)!;
    const active = runningProvisions.get(providerId);
    if (active && active.operationId === operationId && active.ownerSessionId === ownerSessionId) {
      runningProvisions.delete(providerId);
      yield* Fiber.interrupt(active.fiber);
      const cancelled: CloudMachineProvisionState = {
        providerId,
        operationId,
        phase: "cancelled",
        message: "Provisioning cancelled.",
        machine: null,
        pairing: null,
      };
      yield* SubscriptionRef.set(ref, { ownerSessionId: null, state: cancelled });
      return cancelled;
    }
    const snapshot = yield* SubscriptionRef.get(ref);
    return projectProvisionStateForSession(snapshot, ownerSessionId);
  });

  const provisionSubscribe = (providerId: CloudMachineProviderId, sessionId: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* getProvider(providerId, "provisionSubscribe");
        const ref = provisionRefs.get(providerId)!;
        return SubscriptionRef.changes(ref).pipe(
          Stream.mapEffect((snapshot) => {
            const projected = projectProvisionStateForSession(snapshot, sessionId);
            // Deliver a one-time pairing credential at most once so remounts or reconnects
            // never replay an already-spent token.
            if (projected.pairing !== null && snapshot.ownerSessionId === sessionId) {
              return SubscriptionRef.update(ref, (current) =>
                current.state.operationId === snapshot.state.operationId &&
                current.state.pairing !== null
                  ? { ...current, state: { ...current.state, pairing: null } }
                  : current,
              ).pipe(Effect.as(projected));
            }
            return Effect.succeed(projected);
          }),
        );
      }),
    );

  const pair = Effect.fn("CloudMachineService.pair")(function* (input: CloudMachineRefInput) {
    const provider = yield* getProvider(input.providerId, "pair");
    return yield* provider.pair({ machineId: input.machineId, appName: input.appName });
  });

  const start = Effect.fn("CloudMachineService.start")(function* (input: CloudMachineRefInput) {
    const provider = yield* getProvider(input.providerId, "start");
    return yield* provider.start({ machineId: input.machineId, appName: input.appName });
  });

  const stop = Effect.fn("CloudMachineService.stop")(function* (input: CloudMachineRefInput) {
    const provider = yield* getProvider(input.providerId, "stop");
    return yield* provider.stop({ machineId: input.machineId, appName: input.appName });
  });

  const destroy = Effect.fn("CloudMachineService.destroy")(function* (input: CloudMachineRefInput) {
    const provider = yield* getProvider(input.providerId, "destroy");
    yield* provider.destroy({ machineId: input.machineId, appName: input.appName });
    return { destroyed: true } satisfies CloudMachineDestroyResult;
  });

  return CloudMachineService.of({
    listProviders,
    checkAuth,
    installCliStart,
    installCliCancel,
    installCliSubscribe,
    loginStart,
    loginCancel,
    loginSubscribe,
    list,
    provisionStart,
    provisionCancel,
    provisionSubscribe,
    pair,
    start,
    stop,
    destroy,
  });
});

const make = Effect.gen(function* () {
  const flyProvider = yield* makeFlyProvider();
  return yield* makeFromProviders([flyProvider]);
});

export const layer = Layer.effect(CloudMachineService, make);
