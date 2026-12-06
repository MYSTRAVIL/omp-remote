import { deviceRoute } from "@omp-remote/protocol";

/** The device tag the tests' phone presents; any valid `DeviceTag` will do. */
export const DEVICE = "test-device";

/** The route of the sealed channel between `machineId` and the tests' phone. */
export function route(machineId: string): string {
  return deviceRoute(machineId, DEVICE);
}
