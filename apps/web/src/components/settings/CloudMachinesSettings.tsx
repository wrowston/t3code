import { useAtomValue, RegistryContext } from "@effect/atom-react";
import {
  type CloudMachinePairingInfo,
  type CloudMachineProviderDescriptor,
  type CloudMachineProviderId,
  type CloudMachineSummary,
  type EnvironmentId,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import {
  CloudIcon,
  CopyIcon,
  ExternalLinkIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { environmentCatalog } from "~/connection/catalog";
import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { requestConfirmDialog } from "~/confirmDialog";
import { m } from "~/i18n/messages";
import { ensureLocalApi } from "~/localApi";
import { cloudMachineEnvironment, useCloudMachineHosts } from "~/state/cloudMachines";
import { type EnvironmentPresentation, usePrimaryEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { useSearchableSetting } from "./settingsSearch";

// Module-scoped so React StrictMode and Settings remounts never replay a one-time pairing token.
const handledProvisionOperationIds = new Set<string>();

function normalizeOrigin(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/u, "").toLowerCase();
}

function findSavedEnvironmentForMachine(
  machine: CloudMachineSummary,
  savedEnvironments: ReadonlyArray<EnvironmentPresentation>,
): EnvironmentPresentation | null {
  if (machine.environmentId !== null) {
    const byId = savedEnvironments.find((env) => env.environmentId === machine.environmentId);
    if (byId) return byId;
  }
  const machineOrigin = normalizeOrigin(machine.url);
  for (const env of savedEnvironments) {
    if (
      Option.isSome(env.entry.profile) &&
      env.entry.profile.value._tag === "BearerConnectionProfile" &&
      normalizeOrigin(env.entry.profile.value.httpBaseUrl) === machineOrigin
    ) {
      return env;
    }
  }
  return null;
}

function findSavedEnvironmentForPairing(
  pairing: CloudMachinePairingInfo,
  savedEnvironments: ReadonlyArray<EnvironmentPresentation>,
): EnvironmentPresentation | null {
  if (pairing.environmentId !== null) {
    const byId = savedEnvironments.find((env) => env.environmentId === pairing.environmentId);
    if (byId) return byId;
  }
  const hostOrigin = normalizeOrigin(pairing.host);
  for (const env of savedEnvironments) {
    if (
      Option.isSome(env.entry.profile) &&
      env.entry.profile.value._tag === "BearerConnectionProfile" &&
      normalizeOrigin(env.entry.profile.value.httpBaseUrl) === hostOrigin
    ) {
      return env;
    }
  }
  return null;
}

function formatMemoryLabel(memoryMb: number | null): string | null {
  if (memoryMb === null) return null;
  if (memoryMb >= 1024 && memoryMb % 1024 === 0) {
    return `${memoryMb / 1024} GB`;
  }
  return `${memoryMb} MB`;
}

function commandFailureMessage(result: unknown, fallback: string): string {
  const error = squashAtomCommandFailure(result as Parameters<typeof squashAtomCommandFailure>[0]);
  if (error instanceof Error) {
    return thrownErrorMessage(error, m) ?? error.message;
  }
  return fallback;
}

export function CloudMachinesSettings({
  savedEnvironments,
}: {
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const hosts = useCloudMachineHosts();
  const primaryEnvironment = usePrimaryEnvironment();

  const defaultHost =
    hosts.find((env) => env.environmentId === primaryEnvironment?.environmentId) ??
    hosts[0] ??
    null;
  const [selectedHostId, setSelectedHostId] = useState<EnvironmentId | null>(null);
  const activeHost = hosts.find((env) => env.environmentId === selectedHostId) ?? defaultHost;

  if (!activeHost) {
    return null;
  }

  return (
    <CloudMachinesHostPanel
      key={activeHost.environmentId}
      environmentId={activeHost.environmentId}
      hosts={hosts}
      onSelectHost={setSelectedHostId}
      savedEnvironments={savedEnvironments}
    />
  );
}

function CloudMachinesHostPanel({
  environmentId,
  hosts,
  onSelectHost,
  savedEnvironments,
}: {
  readonly environmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<EnvironmentPresentation>;
  readonly onSelectHost: (environmentId: EnvironmentId) => void;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const searchableSetting = useSearchableSetting();

  const providersQuery = useEnvironmentQuery(
    cloudMachineEnvironment.providers({ environmentId, input: {} }),
    messages,
  );
  const providers = providersQuery.data?.providers ?? [];
  const [selectedProviderId, setSelectedProviderId] = useState<CloudMachineProviderId>("fly");
  const activeProvider: CloudMachineProviderDescriptor | null =
    providers.find((item) => item.id === selectedProviderId) ?? providers[0] ?? null;

  if (!activeProvider) {
    if (providersQuery.isPending) {
      return (
        <SettingsSection {...searchableSetting("cloud-machines")} title={gt`Cloud machines`}>
          <SettingsRow
            title={gt`Loading cloud providers…`}
            description={gt`Checking available cloud machine providers on this host.`}
            control={<Spinner size="sm" />}
          />
        </SettingsSection>
      );
    }
    return null;
  }

  return (
    <CloudMachinesProviderSection
      environmentId={environmentId}
      hosts={hosts}
      onSelectHost={onSelectHost}
      providers={providers}
      provider={activeProvider}
      onSelectProvider={setSelectedProviderId}
      savedEnvironments={savedEnvironments}
      onRefreshAll={() => {
        registry.refresh(cloudMachineEnvironment.providers({ environmentId, input: {} }));
        registry.refresh(
          cloudMachineEnvironment.authStatus({
            environmentId,
            input: { providerId: activeProvider.id },
          }),
        );
        registry.refresh(
          cloudMachineEnvironment.list({
            environmentId,
            input: { providerId: activeProvider.id },
          }),
        );
      }}
    />
  );
}

function CloudMachinesProviderSection({
  environmentId,
  hosts,
  onSelectHost,
  providers,
  provider,
  onSelectProvider,
  savedEnvironments,
  onRefreshAll,
}: {
  readonly environmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<EnvironmentPresentation>;
  readonly onSelectHost: (environmentId: EnvironmentId) => void;
  readonly providers: ReadonlyArray<CloudMachineProviderDescriptor>;
  readonly provider: CloudMachineProviderDescriptor;
  readonly onSelectProvider: (providerId: CloudMachineProviderId) => void;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly onRefreshAll: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const searchableSetting = useSearchableSetting();

  const providerId = provider.id;
  const authQuery = useEnvironmentQuery(
    cloudMachineEnvironment.authStatus({ environmentId, input: { providerId } }),
    messages,
  );
  const auth = authQuery.data;

  const machinesQuery = useEnvironmentQuery(
    auth?.authenticated
      ? cloudMachineEnvironment.list({ environmentId, input: { providerId } })
      : null,
    messages,
  );

  const installResult = useAtomValue(
    cloudMachineEnvironment.cliInstallState({ environmentId, input: { providerId } }),
  );
  const installState = AsyncResult.isSuccess(installResult) ? installResult.value : null;

  const loginResult = useAtomValue(
    cloudMachineEnvironment.loginState({ environmentId, input: { providerId } }),
  );
  const loginState = AsyncResult.isSuccess(loginResult) ? loginResult.value : null;

  const provisionResult = useAtomValue(
    cloudMachineEnvironment.provisionState({ environmentId, input: { providerId } }),
  );
  const provisionState = AsyncResult.isSuccess(provisionResult) ? provisionResult.value : null;

  const canManage = useAtomValue(
    cloudMachineEnvironment.provisionStart.permissionAtom(environmentId),
  );

  const installCliStart = useAtomCommand(cloudMachineEnvironment.installCliStart, {
    reportFailure: false,
  });
  const installCliCancel = useAtomCommand(cloudMachineEnvironment.installCliCancel, {
    reportFailure: false,
  });
  const loginStart = useAtomCommand(cloudMachineEnvironment.loginStart, { reportFailure: false });
  const loginCancel = useAtomCommand(cloudMachineEnvironment.loginCancel, { reportFailure: false });
  const provisionStart = useAtomCommand(cloudMachineEnvironment.provisionStart, {
    reportFailure: false,
  });
  const provisionCancel = useAtomCommand(cloudMachineEnvironment.provisionCancel, {
    reportFailure: false,
  });
  const pairMachine = useAtomCommand(cloudMachineEnvironment.pair, { reportFailure: false });
  const startMachine = useAtomCommand(cloudMachineEnvironment.start, { reportFailure: false });
  const stopMachine = useAtomCommand(cloudMachineEnvironment.stop, { reportFailure: false });
  const destroyMachine = useAtomCommand(cloudMachineEnvironment.destroy, { reportFailure: false });
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  const removeEnvironment = useAtomCommand(environmentCatalog.remove, { reportFailure: false });

  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [machineName, setMachineName] = useState("");
  const [region, setRegion] = useState(provider.defaultRegion);
  const [presetId, setPresetId] = useState(provider.defaultPresetId);
  const [diskSizeGb, setDiskSizeGb] = useState(provider.defaultDiskSizeGb);
  const [autoStop, setAutoStop] = useState(true);
  const [customImage, setCustomImage] = useState("");
  const [busyMachineKey, setBusyMachineKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const refreshedInstallOpRef = useRef<string | null>(null);
  const refreshedLoginFlowRef = useRef<string | null>(null);

  const installSucceededOp = installState?.phase === "succeeded" ? installState.operationId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes host auth probe once after server-driven CLI install finishes
  useEffect(() => {
    if (!installSucceededOp || refreshedInstallOpRef.current === installSucceededOp) return;
    refreshedInstallOpRef.current = installSucceededOp;
    registry.refresh(cloudMachineEnvironment.authStatus({ environmentId, input: { providerId } }));
  }, [installSucceededOp, registry, environmentId, providerId]);

  const loginSucceededFlow = loginState?.phase === "succeeded" ? loginState.flowId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes host auth and machine list once after Fly browser login finishes
  useEffect(() => {
    if (!loginSucceededFlow || refreshedLoginFlowRef.current === loginSucceededFlow) return;
    refreshedLoginFlowRef.current = loginSucceededFlow;
    registry.refresh(cloudMachineEnvironment.authStatus({ environmentId, input: { providerId } }));
    registry.refresh(cloudMachineEnvironment.list({ environmentId, input: { providerId } }));
  }, [loginSucceededFlow, registry, environmentId, providerId]);

  const autoPairOperationId =
    provisionState?.phase === "succeeded" && provisionState.pairing !== null
      ? provisionState.operationId
      : null;
  const autoPairingPayload: CloudMachinePairingInfo | null =
    provisionState?.phase === "succeeded" ? provisionState.pairing : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-pairs the newly provisioned remote machine once per completed server operation
  useEffect(() => {
    if (!autoPairOperationId || !autoPairingPayload) return;
    if (handledProvisionOperationIds.has(autoPairOperationId)) return;
    handledProvisionOperationIds.add(autoPairOperationId);
    registry.refresh(cloudMachineEnvironment.list({ environmentId, input: { providerId } }));
    if (findSavedEnvironmentForPairing(autoPairingPayload, savedEnvironments) !== null) {
      return;
    }
    void connectPairing({
      host: autoPairingPayload.host,
      pairingCode: autoPairingPayload.pairingCode,
      ...(autoPairingPayload.environmentId
        ? { expectedEnvironmentId: autoPairingPayload.environmentId }
        : {}),
    }).then((result) => {
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Cloud machine connected`,
          description: gt`${{ name: autoPairingPayload.label }} is paired and ready in Environments.`,
        });
      } else if (!isAtomCommandInterrupted(result)) {
        const message = commandFailureMessage(
          result,
          gt`Machine deployed, but automatic pairing failed. Click Connect on the machine row to retry.`,
        );
        setActionError(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Automatic pairing failed`,
            description: message,
          }),
        );
      }
    });
  }, [
    autoPairOperationId,
    autoPairingPayload,
    connectPairing,
    environmentId,
    gt,
    providerId,
    registry,
    savedEnvironments,
  ]);

  const isInstallingCli =
    installState?.phase === "installing" || installState?.phase === "verifying";
  const isLoggingIn = loginState?.phase === "starting" || loginState?.phase === "waiting";
  const isProvisioning =
    provisionState !== null &&
    provisionState.phase !== "idle" &&
    provisionState.phase !== "succeeded" &&
    provisionState.phase !== "failed" &&
    provisionState.phase !== "cancelled";

  const openSignInUrl = async (url: string) => {
    if (window.desktopBridge) {
      await ensureLocalApi().shell.openExternal(url);
      return;
    }
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    if (!opened) {
      await ensureLocalApi().shell.openExternal(url);
    }
  };

  const copyText = async (text: string, label: string) => {
    if (!navigator.clipboard) return;
    await navigator.clipboard.writeText(text).then(
      () => {
        toastManager.add({
          type: "success",
          title: label,
        });
      },
      () => undefined,
    );
  };

  const handleInstallCli = async () => {
    setActionError(null);
    const result = await installCliStart({ environmentId, input: { providerId } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setActionError(commandFailureMessage(result, gt`Could not start CLI installation.`));
    }
  };

  const handleCancelInstallCli = async () => {
    if (!installState?.operationId) return;
    await installCliCancel({
      environmentId,
      input: { providerId, operationId: installState.operationId },
    });
  };

  const handleLogin = async () => {
    setActionError(null);
    const result = await loginStart({ environmentId, input: { providerId } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setActionError(commandFailureMessage(result, gt`Could not start cloud provider sign-in.`));
    }
  };

  const handleCancelLogin = async () => {
    if (!loginState?.flowId) return;
    await loginCancel({
      environmentId,
      input: { providerId, flowId: loginState.flowId },
    });
  };

  const handleStartProvision = async () => {
    setActionError(null);
    const trimmedName = machineName.trim();
    const trimmedImage = customImage.trim();
    const result = await provisionStart({
      environmentId,
      input: {
        providerId,
        ...(trimmedName.length > 0 ? { name: trimmedName } : {}),
        region,
        presetId,
        diskSizeGb,
        autoStop,
        ...(trimmedImage.length > 0 ? { image: trimmedImage } : {}),
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setActionError(commandFailureMessage(result, gt`Could not start provisioning.`));
      }
      return;
    }
    setCreateDialogOpen(false);
    setMachineName("");
  };

  const handleCancelProvision = async () => {
    if (!provisionState?.operationId) return;
    await provisionCancel({
      environmentId,
      input: { providerId, operationId: provisionState.operationId },
    });
  };

  const handleConnectMachine = async (machine: CloudMachineSummary) => {
    setActionError(null);
    setBusyMachineKey(`pair:${machine.id}`);
    const pairResult = await pairMachine({
      environmentId,
      input: { providerId, machineId: machine.id, appName: machine.appName },
    });
    if (pairResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(pairResult)) {
        setActionError(commandFailureMessage(pairResult, gt`Could not pair this machine.`));
      }
      setBusyMachineKey(null);
      return;
    }
    const info = pairResult.value;
    const connectResult = await connectPairing({
      host: info.host,
      pairingCode: info.pairingCode,
      ...(info.environmentId ? { expectedEnvironmentId: info.environmentId } : {}),
    });
    if (connectResult._tag === "Failure" && !isAtomCommandInterrupted(connectResult)) {
      setActionError(commandFailureMessage(connectResult, gt`Could not connect to this machine.`));
    } else if (connectResult._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Cloud machine connected`,
        description: gt`${{ name: machine.name }} is now paired in Environments.`,
      });
    }
    setBusyMachineKey(null);
  };

  const handleStartMachine = async (
    machine: CloudMachineSummary,
    savedEnv: EnvironmentPresentation | null,
  ) => {
    setActionError(null);
    setBusyMachineKey(`start:${machine.id}`);
    const result = await startMachine({
      environmentId,
      input: { providerId, machineId: machine.id, appName: machine.appName },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setActionError(commandFailureMessage(result, gt`Could not start machine.`));
      }
      setBusyMachineKey(null);
      return;
    }
    if (savedEnv && !savedEnv.entry.enabled) {
      await setEnvironmentEnabled({ environmentId: savedEnv.environmentId, enabled: true });
    }
    setBusyMachineKey(null);
  };

  const handleStopMachine = async (
    machine: CloudMachineSummary,
    savedEnv: EnvironmentPresentation | null,
  ) => {
    setActionError(null);
    setBusyMachineKey(`stop:${machine.id}`);
    // Pause T3 Code's reconnect supervisor before stopping so Fly Proxy's auto_start_machines
    // does not immediately wake the machine back up on the next backoff probe.
    if (savedEnv && savedEnv.entry.enabled) {
      await setEnvironmentEnabled({ environmentId: savedEnv.environmentId, enabled: false });
    }
    const result = await stopMachine({
      environmentId,
      input: { providerId, machineId: machine.id, appName: machine.appName },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setActionError(commandFailureMessage(result, gt`Could not stop machine.`));
    }
    setBusyMachineKey(null);
  };

  const handleDestroyMachine = async (
    machine: CloudMachineSummary,
    savedEnv: EnvironmentPresentation | null,
  ) => {
    const confirmed = await requestConfirmDialog(
      gt`Destroy "${{ name: machine.name }}"? This permanently deletes the ${{ provider: provider.displayName }} app (${{ appName: machine.appName }}) and its persistent home volume, including any unpushed work and agent credentials stored on it.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;

    setActionError(null);
    setBusyMachineKey(`destroy:${machine.id}`);
    const result = await destroyMachine({
      environmentId,
      input: { providerId, machineId: machine.id, appName: machine.appName },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setActionError(commandFailureMessage(result, gt`Could not destroy machine.`));
      }
      setBusyMachineKey(null);
      return;
    }
    if (savedEnv) {
      await removeEnvironment(savedEnv.environmentId);
    }
    toastManager.add({
      type: "success",
      title: gt`Cloud machine destroyed`,
      description: gt`${{ name: machine.name }} has been removed from ${{ provider: provider.displayName }}.`,
    });
    setBusyMachineKey(null);
  };

  const machines = machinesQuery.data?.machines ?? [];

  const statusBadge = (machine: CloudMachineSummary) => {
    switch (machine.state) {
      case "started":
        return <Badge variant="success">{gt`Running`}</Badge>;
      case "stopped":
        return <Badge variant="secondary">{gt`Stopped`}</Badge>;
      case "starting":
      case "creating":
        return <Badge variant="info">{gt`Starting`}</Badge>;
      case "stopping":
      case "destroying":
        return <Badge variant="warning">{gt`Stopping`}</Badge>;
      default:
        return <Badge variant="outline">{gt`Unknown`}</Badge>;
    }
  };

  return (
    <SettingsSection
      {...searchableSetting("cloud-machines")}
      title={gt`Cloud machines`}
      description={
        providers.length === 1
          ? gt`Spin up remote agent machines on ${{ provider: provider.displayName }}. More providers coming soon.`
          : gt`Spin up remote agent machines on your cloud provider.`
      }
      headerAction={
        <div className="flex items-center gap-1.5">
          {hosts.length > 1 ? (
            <Select
              value={environmentId}
              onValueChange={(next) => {
                if (next) onSelectHost(next as EnvironmentId);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Host environment`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {hosts.map((host) => (
                  <SelectItem key={host.environmentId} value={host.environmentId}>
                    {host.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {providers.length > 1 ? (
            <Select
              value={providerId}
              onValueChange={(next) => {
                if (next) onSelectProvider(next as CloudMachineProviderId);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Cloud provider`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {providers.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.displayName}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={onRefreshAll}
            disabled={authQuery.isPending || machinesQuery.isPending}
            aria-label={gt`Refresh cloud machines`}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
          {auth?.authenticated ? (
            <Button
              size="sm"
              onClick={() => setCreateDialogOpen(true)}
              disabled={!canManage || isProvisioning}
            >
              <PlusIcon className="size-3.5" />
              <T>New cloud machine</T>
            </Button>
          ) : null}
        </div>
      }
    >
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-2">
            <CloudIcon className="size-4 text-muted-foreground" />
            <span>{provider.displayName}</span>
            {auth?.cliVersion ? (
              <span className="font-mono text-xs font-normal text-muted-foreground">
                v{auth.cliVersion}
              </span>
            ) : null}
          </span>
        }
        description={
          authQuery.isPending && !auth ? (
            gt`Checking ${{ provider: provider.displayName }} CLI status…`
          ) : !auth?.cliInstalled ? (
            <T>
              Install the <Var>{provider.displayName}</Var> CLI on this host to launch remote agent
              machines with persistent home storage and no local Docker required.
            </T>
          ) : auth.authenticated ? (
            auth.accountEmail ? (
              <T>
                Signed in as{" "}
                <RedactedSensitiveText
                  value={auth.accountEmail}
                  ariaLabel={gt`Toggle account visibility`}
                  revealTooltip={gt`Click to reveal account`}
                  hideTooltip={gt`Click to hide account`}
                  className="align-baseline text-xs"
                />
                . Machines run T3 Code as a non-root user with{" "}
                <code className="font-mono text-xs">$HOME</code> on a persistent volume.
              </T>
            ) : (
              <T>
                Signed in to <Var>{provider.displayName}</Var>.
              </T>
            )
          ) : (
            <T>
              Sign in to <Var>{provider.displayName}</Var> to spin up and manage remote agent
              machines.
            </T>
          )
        }
        control={
          authQuery.isPending && !auth ? (
            <Spinner size="sm" />
          ) : !auth?.cliInstalled ? (
            isInstallingCli ? (
              <div className="flex items-center gap-2">
                <Spinner size="sm" />
                <Button size="sm" variant="outline" onClick={() => void handleCancelInstallCli()}>
                  <T>Cancel</T>
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                {provider.canInstallCli ? (
                  <Button size="sm" onClick={() => void handleInstallCli()} disabled={!canManage}>
                    <T>
                      Install <Var>{provider.displayName}</Var> CLI
                    </T>
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" onClick={onRefreshAll}>
                  <T>Recheck</T>
                </Button>
              </div>
            )
          ) : !auth.authenticated ? (
            isLoggingIn ? (
              <Button size="sm" variant="outline" onClick={() => void handleCancelLogin()}>
                <T>Cancel</T>
              </Button>
            ) : (
              <Button size="sm" onClick={() => void handleLogin()} disabled={!canManage}>
                <T>
                  Sign in to <Var>{provider.displayName}</Var>
                </T>
              </Button>
            )
          ) : (
            <Badge variant="success">{gt`Connected`}</Badge>
          )
        }
      />

      {!auth?.cliInstalled && (installState?.phase === "failed" || !provider.canInstallCli) ? (
        <div className="border-t border-border/60 px-3 py-2.5 sm:px-4">
          <p className="text-xs text-muted-foreground">
            <T>Manual install command:</T>{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
              {provider.installCommandHint}
            </code>
          </p>
        </div>
      ) : null}

      {isInstallingCli && installState?.message ? (
        <div className="border-t border-border/60 px-3 py-2.5 sm:px-4">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner size="sm" />
            <span>{installState.message}</span>
          </div>
        </div>
      ) : null}

      {isLoggingIn ? (
        <div className="border-t border-border/60 bg-muted/20 px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-foreground">
              <Spinner size="sm" />
              <span>
                {loginState?.authorizationUrl
                  ? gt`Finish signing in to ${{ provider: provider.displayName }} in your browser.`
                  : (loginState?.message ?? gt`Waiting for sign-in link…`)}
              </span>
            </div>
            {loginState?.authorizationUrl ? (
              <div className="flex items-center gap-1.5">
                <Button size="sm" onClick={() => void openSignInUrl(loginState.authorizationUrl!)}>
                  <ExternalLinkIcon className="size-3.5" />
                  <T>Open sign-in page</T>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void copyText(loginState.authorizationUrl!, gt`Sign-in link copied`)
                  }
                >
                  <CopyIcon className="size-3.5" />
                  <T>Copy link</T>
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {isProvisioning ? (
        <div className="border-t border-border/60 bg-muted/20 px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-foreground">
              <Spinner size="sm" />
              <span>{provisionState?.message ?? gt`Provisioning cloud machine…`}</span>
            </div>
            <Button size="sm" variant="outline" onClick={() => void handleCancelProvision()}>
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      ) : null}

      {actionError ||
      installState?.phase === "failed" ||
      loginState?.phase === "failed" ||
      provisionState?.phase === "failed" ? (
        <div className="border-t border-border/60 px-3 py-2.5 sm:px-4">
          <Alert variant="error">
            <AlertDescription>
              {actionError ??
                provisionState?.message ??
                loginState?.message ??
                installState?.message}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {auth?.authenticated ? (
        machinesQuery.isPending && machines.length === 0 ? (
          <SettingsRow title={gt`Loading cloud machines…`} control={<Spinner size="sm" />} />
        ) : machines.length === 0 ? (
          <SettingsRow
            title={gt`No cloud machines yet`}
            description={gt`Launch a ${{ provider: provider.displayName }} machine with Node, Bun, git, gh, ripgrep, and coding agent CLIs preinstalled on a persistent $HOME volume.`}
            control={
              <Button
                size="sm"
                variant="outline"
                onClick={() => setCreateDialogOpen(true)}
                disabled={!canManage || isProvisioning}
              >
                <PlusIcon className="size-3.5" />
                <T>Launch machine</T>
              </Button>
            }
          />
        ) : (
          machines.map((machine) => {
            const savedEnv = findSavedEnvironmentForMachine(machine, savedEnvironments);
            const memoryText = formatMemoryLabel(machine.memoryMb);
            const specParts = [
              machine.region,
              machine.cpus !== null ? `${machine.cpus} vCPU` : null,
              memoryText,
              machine.diskSizeGb !== null ? `${machine.diskSizeGb} GB` : null,
              machine.autoStop ? gt`Auto-stop` : null,
            ].filter((part): part is string => part !== null);
            const isRowBusy = busyMachineKey !== null && busyMachineKey.endsWith(`:${machine.id}`);
            return (
              <SettingsRow
                key={`${machine.appName}:${machine.id}`}
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>{machine.name}</span>
                    {statusBadge(machine)}
                    {savedEnv ? <Badge variant="outline">{gt`Paired`}</Badge> : null}
                  </span>
                }
                description={
                  <span className="font-mono text-xs text-muted-foreground">
                    {specParts.join(" · ")}
                  </span>
                }
                control={
                  <div className="flex flex-wrap items-center gap-1.5">
                    {machine.state === "started" && !savedEnv ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canManage || isRowBusy}
                        onClick={() => void handleConnectMachine(machine)}
                      >
                        {busyMachineKey === `pair:${machine.id}` ? <Spinner size="sm" /> : null}
                        <T>Connect</T>
                      </Button>
                    ) : null}
                    {machine.state === "stopped" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canManage || isRowBusy}
                        onClick={() => void handleStartMachine(machine, savedEnv)}
                      >
                        {busyMachineKey === `start:${machine.id}` ? (
                          <Spinner size="sm" />
                        ) : (
                          <PlayIcon className="size-3.5" />
                        )}
                        <T>Start</T>
                      </Button>
                    ) : null}
                    {machine.state === "started" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canManage || isRowBusy}
                        onClick={() => void handleStopMachine(machine, savedEnv)}
                      >
                        {busyMachineKey === `stop:${machine.id}` ? (
                          <Spinner size="sm" />
                        ) : (
                          <SquareIcon className="size-3.5" />
                        )}
                        <T>Stop</T>
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={!canManage || isRowBusy}
                      onClick={() => void handleDestroyMachine(machine, savedEnv)}
                      aria-label={gt`Destroy ${{ name: machine.name }}`}
                    >
                      {busyMachineKey === `destroy:${machine.id}` ? (
                        <Spinner size="sm" />
                      ) : (
                        <Trash2Icon className="size-3.5" />
                      )}
                      <T>Destroy</T>
                    </Button>
                  </div>
                }
              />
            );
          })
        )
      ) : null}

      <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>
                New <Var>{provider.displayName}</Var> cloud machine
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Deploys a remote T3 Code machine with Node, Bun, git, gh, ripgrep, and coding agent
                CLIs preinstalled, with <code className="font-mono text-xs">$HOME</code> mounted on
                a persistent volume.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  <T>Machine name</T>
                </span>
                <Input
                  value={machineName}
                  onChange={(event) => setMachineName(event.target.value)}
                  placeholder={gt`Optional (e.g. dev-box)`}
                  maxLength={64}
                />
              </label>

              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  <T>Region</T>
                </span>
                <Select
                  value={region}
                  onValueChange={(next) => {
                    if (next) setRegion(next);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {provider.regions.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.id.toUpperCase()} ({item.label})
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  <T>CPU & memory</T>
                </span>
                <Select
                  value={presetId}
                  onValueChange={(next) => {
                    if (next) setPresetId(next);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {provider.presets.map((preset) => (
                      <SelectItem key={preset.id} value={preset.id}>
                        {preset.label}: {preset.description}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  <T>Persistent home volume</T>
                </span>
                <Select
                  value={String(diskSizeGb)}
                  onValueChange={(next) => {
                    if (next) setDiskSizeGb(Number(next));
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {provider.diskSizeGbOptions.map((sizeGb) => (
                      <SelectItem key={sizeGb} value={String(sizeGb)}>
                        {sizeGb} GB
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    <T>Idle auto-stop</T>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Stops compute when idle and wakes on reconnect. Your volume and agent logins
                      persist.
                    </T>
                  </p>
                </div>
                <Switch checked={autoStop} onCheckedChange={setAutoStop} />
              </div>

              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">
                  <T>Prebuilt image (optional)</T>
                </span>
                <Input
                  value={customImage}
                  onChange={(event) => setCustomImage(event.target.value)}
                  placeholder={gt`Leave blank to build remotely on ${{ provider: provider.displayName }}`}
                  maxLength={256}
                />
              </label>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button onClick={() => void handleStartProvision()} disabled={!canManage}>
              <T>Create & connect</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
