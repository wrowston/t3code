import type {
  CloudMachineAuthStatus,
  CloudMachineOperationError,
  CloudMachinePairingInfo,
  CloudMachineProviderDescriptor,
  CloudMachineProvisionInput,
  CloudMachineProvisionPhase,
  CloudMachineSummary,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

export type CloudMachineProvisionProgressPhase = Exclude<
  CloudMachineProvisionPhase,
  "idle" | "succeeded" | "failed" | "cancelled"
>;

export interface CloudMachineRef {
  readonly machineId: string;
  readonly appName: string;
}

export interface CloudMachineProvisionResult {
  readonly machine: CloudMachineSummary;
  readonly pairing: CloudMachinePairingInfo;
}

export interface CloudProvider {
  readonly descriptor: CloudMachineProviderDescriptor;
  readonly checkAuth: Effect.Effect<CloudMachineAuthStatus, CloudMachineOperationError>;
  readonly installCli?: (hooks: {
    readonly onPhase: (phase: "installing" | "verifying", message: string) => Effect.Effect<void>;
  }) => Effect.Effect<CloudMachineAuthStatus, CloudMachineOperationError>;
  readonly login: (hooks: {
    readonly onAuthorizationUrl: (url: string) => Effect.Effect<void>;
  }) => Effect.Effect<CloudMachineAuthStatus, CloudMachineOperationError>;
  readonly provision: (
    input: CloudMachineProvisionInput,
    hooks: {
      readonly onProgress: (
        phase: CloudMachineProvisionProgressPhase,
        message: string,
      ) => Effect.Effect<void>;
    },
  ) => Effect.Effect<CloudMachineProvisionResult, CloudMachineOperationError>;
  readonly list: Effect.Effect<ReadonlyArray<CloudMachineSummary>, CloudMachineOperationError>;
  readonly pair: (
    ref: CloudMachineRef,
  ) => Effect.Effect<CloudMachinePairingInfo, CloudMachineOperationError>;
  readonly start: (
    ref: CloudMachineRef,
  ) => Effect.Effect<CloudMachineSummary, CloudMachineOperationError>;
  readonly stop: (
    ref: CloudMachineRef,
  ) => Effect.Effect<CloudMachineSummary, CloudMachineOperationError>;
  readonly destroy: (ref: CloudMachineRef) => Effect.Effect<void, CloudMachineOperationError>;
}
