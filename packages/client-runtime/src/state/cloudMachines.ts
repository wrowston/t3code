import { type CloudMachineProviderId, type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function offersCloudMachines(
  serverConfig:
    | { readonly environment?: { readonly capabilities?: { readonly cloudMachines?: boolean } } }
    | null
    | undefined,
): boolean {
  return serverConfig?.environment?.capabilities?.cloudMachines === true;
}

export function createCloudMachineEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const providers = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:cloud-machines:providers",
    tag: WS_METHODS.cloudMachinesListProviders,
    staleTimeMs: 60_000,
  });

  const authStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:cloud-machines:auth-status",
    tag: WS_METHODS.cloudMachinesCheckAuth,
    staleTimeMs: 10_000,
  });

  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:cloud-machines:list",
    tag: WS_METHODS.cloudMachinesList,
    staleTimeMs: 10_000,
  });

  const cliInstallState = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:cloud-machines:cli-install-state",
    tag: WS_METHODS.cloudMachinesInstallCliSubscribe,
    idleTtlMs: 0,
  });

  const loginState = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:cloud-machines:login-state",
    tag: WS_METHODS.cloudMachinesLoginSubscribe,
    idleTtlMs: 0,
  });

  const provisionState = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:cloud-machines:provision-state",
    tag: WS_METHODS.cloudMachinesProvisionSubscribe,
    idleTtlMs: 0,
  });

  const refreshProviderState = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    providerId: CloudMachineProviderId,
  ) =>
    Effect.sync(() => {
      registry.refresh(authStatus({ environmentId, input: { providerId } }));
      registry.refresh(list({ environmentId, input: { providerId } }));
    });

  const refreshMachines = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    providerId: CloudMachineProviderId,
  ) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: { providerId } }));
    });

  const installCliStart = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:install-cli-start",
    tag: WS_METHODS.cloudMachinesInstallCliStart,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => `${environmentId}:${input.providerId}`,
    },
  });

  const installCliCancel = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:install-cli-cancel",
    tag: WS_METHODS.cloudMachinesInstallCliCancel,
  });

  const loginStart = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:login-start",
    tag: WS_METHODS.cloudMachinesLoginStart,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => `${environmentId}:${input.providerId}`,
    },
  });

  const loginCancel = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:login-cancel",
    tag: WS_METHODS.cloudMachinesLoginCancel,
  });

  const provisionStart = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:provision-start",
    tag: WS_METHODS.cloudMachinesProvisionStart,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => `${environmentId}:${input.providerId}`,
    },
  });

  const provisionCancel = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:provision-cancel",
    tag: WS_METHODS.cloudMachinesProvisionCancel,
  });

  const pair = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:pair",
    tag: WS_METHODS.cloudMachinesPair,
  });

  const start = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:start",
    tag: WS_METHODS.cloudMachinesStart,
    onSuccess: ({ environmentId, input }, registry) =>
      refreshMachines(registry, environmentId, input.providerId),
  });

  const stop = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:stop",
    tag: WS_METHODS.cloudMachinesStop,
    onSuccess: ({ environmentId, input }, registry) =>
      refreshMachines(registry, environmentId, input.providerId),
  });

  const destroy = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-machines:destroy",
    tag: WS_METHODS.cloudMachinesDestroy,
    onSuccess: ({ environmentId, input }, registry) =>
      refreshMachines(registry, environmentId, input.providerId),
  });

  return {
    providers,
    authStatus,
    list,
    cliInstallState,
    loginState,
    provisionState,
    installCliStart,
    installCliCancel,
    loginStart,
    loginCancel,
    provisionStart,
    provisionCancel,
    pair,
    start,
    stop,
    destroy,
    refreshProviderState,
    refreshMachines,
  };
}
