import { CommandError, runOk, sleep } from "./exec.js";

export interface DevicectlDisplay {
  name: string;
  displayId: number;
  uniqueId: string;
  active?: boolean;
  primary?: boolean;
  backlightState: string;
  currentOrientation: string;
  nativeSize: [number, number];
}

/**
 * Integrated (built-in) displays as devicectl reports them; works for simulators in Xcode 27.
 * devicectl is a client of a CoreDevice service every process on the Mac shares; while that was
 * saturated (load average near 1000, 2026-11-17) it twice exited 1 with no output and then
 * answered normally, so a failed query is asked again, up to three times.
 */
export async function devicectlDisplays(udid: string): Promise<DevicectlDisplay[]> {
  const args = ["devicectl", "device", "info", "displays", "-d", udid, "--quiet", "--json-output", "-"];
  let stdout = "";
  for (let attempt = 1; ; attempt++) {
    try {
      ({ stdout } = await runOk("xcrun", args, { timeoutMs: 30_000 }));
      break;
    } catch (err) {
      if (!(err instanceof CommandError) || attempt === 3) throw err;
      await sleep(1000);
    }
  }
  const json = JSON.parse(stdout) as {
    info: { outcome: string };
    result?: { displays: Array<DevicectlDisplay & { type: Record<string, unknown> }> };
  };
  if (json.info.outcome !== "success" || !json.result) {
    throw new Error(`devicectl displays failed: outcome ${json.info.outcome}`);
  }
  return json.result.displays.filter((d) => "integrated" in d.type);
}
