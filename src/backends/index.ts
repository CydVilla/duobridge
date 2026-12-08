import type { SimulatorBackend } from "../backend.js";
import type { SimDevice } from "../simctl.js";
import { DuoBackend } from "./duo.js";
import { SimctlBackend } from "./simctl.js";

/** Most specific first; the generic simctl backend handles every other iPhone and iPad. */
const BACKENDS: SimulatorBackend[] = [new DuoBackend(), new SimctlBackend()];

export function backendFor(device: SimDevice): SimulatorBackend {
  return BACKENDS.find((b) => b.handles(device))!;
}
