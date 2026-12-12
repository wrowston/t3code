import {
  createCloudMachineEnvironmentAtoms,
  offersCloudMachines,
} from "@t3tools/client-runtime/state/cloudMachines";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";
import { useEnvironmentsWithScope } from "./session";

export const cloudMachineEnvironment = createCloudMachineEnvironmentAtoms(connectionAtomRuntime);

export function useCloudMachineHosts() {
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && offersCloudMachines(environment.serverConfig),
  );
  const permitted = useEnvironmentsWithScope(supported, AuthEnvironmentMaintainScope);
  return supported.filter((environment) => permitted.has(environment.environmentId));
}
