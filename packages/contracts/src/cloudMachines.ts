import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SignInUrl } from "./providerSetup.ts";

export const CloudMachineProviderId = Schema.Literals(["fly"]);
export type CloudMachineProviderId = typeof CloudMachineProviderId.Type;

export const CloudMachineCpuKind = Schema.Literals(["shared", "performance"]);
export type CloudMachineCpuKind = typeof CloudMachineCpuKind.Type;

export const CloudMachineRegion = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type CloudMachineRegion = typeof CloudMachineRegion.Type;

export const CloudMachineSizePreset = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  cpus: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  cpuKind: CloudMachineCpuKind,
  memoryMb: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 262_144 })),
});
export type CloudMachineSizePreset = typeof CloudMachineSizePreset.Type;

export const CloudMachineProviderDescriptor = Schema.Struct({
  id: CloudMachineProviderId,
  displayName: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  regions: Schema.Array(CloudMachineRegion),
  defaultRegion: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  presets: Schema.Array(CloudMachineSizePreset),
  defaultPresetId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  diskSizeGbOptions: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  defaultDiskSizeGb: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  canInstallCli: Schema.Boolean,
  installCommandHint: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type CloudMachineProviderDescriptor = typeof CloudMachineProviderDescriptor.Type;

export const CloudMachineProvidersResult = Schema.Struct({
  providers: Schema.Array(CloudMachineProviderDescriptor),
});
export type CloudMachineProvidersResult = typeof CloudMachineProvidersResult.Type;

export const CloudMachineProviderInput = Schema.Struct({
  providerId: CloudMachineProviderId,
});
export type CloudMachineProviderInput = typeof CloudMachineProviderInput.Type;

export const CloudMachineAuthStatus = Schema.Struct({
  providerId: CloudMachineProviderId,
  cliInstalled: Schema.Boolean,
  cliVersion: Schema.NullOr(TrimmedNonEmptyString),
  authenticated: Schema.Boolean,
  accountEmail: Schema.NullOr(TrimmedNonEmptyString),
  detail: Schema.NullOr(Schema.String),
});
export type CloudMachineAuthStatus = typeof CloudMachineAuthStatus.Type;

const CloudMachineOperationId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const CloudMachineCliInstallPhase = Schema.Literals([
  "idle",
  "installing",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
]);
export type CloudMachineCliInstallPhase = typeof CloudMachineCliInstallPhase.Type;

export const CloudMachineCliInstallState = Schema.Struct({
  providerId: CloudMachineProviderId,
  operationId: Schema.NullOr(CloudMachineOperationId),
  phase: CloudMachineCliInstallPhase,
  message: Schema.NullOr(Schema.String),
});
export type CloudMachineCliInstallState = typeof CloudMachineCliInstallState.Type;

export const CloudMachineCliInstallCancelInput = Schema.Struct({
  providerId: CloudMachineProviderId,
  operationId: CloudMachineOperationId,
});
export type CloudMachineCliInstallCancelInput = typeof CloudMachineCliInstallCancelInput.Type;

export const CloudMachineLoginPhase = Schema.Literals([
  "idle",
  "starting",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
]);
export type CloudMachineLoginPhase = typeof CloudMachineLoginPhase.Type;

export const CloudMachineLoginState = Schema.Struct({
  providerId: CloudMachineProviderId,
  flowId: Schema.NullOr(CloudMachineOperationId),
  phase: CloudMachineLoginPhase,
  authorizationUrl: Schema.NullOr(SignInUrl),
  message: Schema.NullOr(Schema.String),
});
export type CloudMachineLoginState = typeof CloudMachineLoginState.Type;

export const CloudMachineLoginCancelInput = Schema.Struct({
  providerId: CloudMachineProviderId,
  flowId: CloudMachineOperationId,
});
export type CloudMachineLoginCancelInput = typeof CloudMachineLoginCancelInput.Type;

export const CloudMachineState = Schema.Literals([
  "started",
  "stopped",
  "starting",
  "stopping",
  "creating",
  "destroying",
  "unknown",
]);
export type CloudMachineState = typeof CloudMachineState.Type;

export const CloudMachineSummary = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  providerId: CloudMachineProviderId,
  appName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  state: CloudMachineState,
  region: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  cpus: Schema.NullOr(Schema.Int),
  memoryMb: Schema.NullOr(Schema.Int),
  diskSizeGb: Schema.NullOr(Schema.Int),
  autoStop: Schema.Boolean,
  url: SignInUrl,
  environmentId: Schema.NullOr(EnvironmentId),
  createdAt: Schema.NullOr(IsoDateTime),
});
export type CloudMachineSummary = typeof CloudMachineSummary.Type;

export const CloudMachineListResult = Schema.Struct({
  providerId: CloudMachineProviderId,
  machines: Schema.Array(CloudMachineSummary),
});
export type CloudMachineListResult = typeof CloudMachineListResult.Type;

export const CloudMachineProvisionInput = Schema.Struct({
  providerId: CloudMachineProviderId,
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  region: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  presetId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  diskSizeGb: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  autoStop: Schema.Boolean,
  image: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type CloudMachineProvisionInput = typeof CloudMachineProvisionInput.Type;

export const CloudMachinePairingInfo = Schema.Struct({
  host: SignInUrl,
  pairingCode: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  environmentId: Schema.NullOr(EnvironmentId),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type CloudMachinePairingInfo = typeof CloudMachinePairingInfo.Type;

export const CloudMachineProvisionPhase = Schema.Literals([
  "idle",
  "creating_app",
  "creating_volume",
  "deploying",
  "waiting_ready",
  "pairing",
  "succeeded",
  "failed",
  "cancelled",
]);
export type CloudMachineProvisionPhase = typeof CloudMachineProvisionPhase.Type;

export const CloudMachineProvisionState = Schema.Struct({
  providerId: CloudMachineProviderId,
  operationId: Schema.NullOr(CloudMachineOperationId),
  phase: CloudMachineProvisionPhase,
  message: Schema.NullOr(Schema.String),
  machine: Schema.NullOr(CloudMachineSummary),
  pairing: Schema.NullOr(CloudMachinePairingInfo),
});
export type CloudMachineProvisionState = typeof CloudMachineProvisionState.Type;

export const CloudMachineProvisionCancelInput = Schema.Struct({
  providerId: CloudMachineProviderId,
  operationId: CloudMachineOperationId,
});
export type CloudMachineProvisionCancelInput = typeof CloudMachineProvisionCancelInput.Type;

export const CloudMachineRefInput = Schema.Struct({
  providerId: CloudMachineProviderId,
  machineId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  appName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type CloudMachineRefInput = typeof CloudMachineRefInput.Type;

export const CloudMachineDestroyResult = Schema.Struct({
  destroyed: Schema.Boolean,
});
export type CloudMachineDestroyResult = typeof CloudMachineDestroyResult.Type;

export class CloudMachineOperationError extends Schema.TaggedError<CloudMachineOperationError>()(
  "CloudMachineOperationError",
  {
    providerId: CloudMachineProviderId,
    operation: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    detail: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
