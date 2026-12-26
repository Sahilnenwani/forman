import type { Rules, WorkerConfig } from "../config.js";
import type { Check } from "../doctor.js";
import { log } from "../log.js";
import { setupStatus, type CheckReport, type SetupControl } from "./status.js";

export interface SetupControlDeps {
  config(): WorkerConfig;
  rules(): Rules;
  hasKey(name: string): boolean;
  autoPick(rules: Rules): boolean;
  runsInDocker: boolean;
  checks(): Promise<Check[]>;
  saveConfirmed(autoPick: boolean): void;
  onConfirmed(): void;
}

export function createSetupControl(deps: SetupControlDeps): SetupControl {
  let report: CheckReport | null = null;
  let running: Promise<CheckReport> | null = null;

  const status = () => {
    const rules = deps.rules();
    return setupStatus({ config: deps.config(), rules, hasKey: deps.hasKey, autoPick: deps.autoPick(rules), runsInDocker: deps.runsInDocker, checks: report });
  };

  const freshReport = async (): Promise<CheckReport> => ({ results: await deps.checks(), at: new Date().toISOString() });

  return {
    status,
    async check() {
      running ??= freshReport().finally(() => {
        running = null;
      });
      report = await running;
      return status();
    },
    forgetChecks() {
      report = null;
    },
    confirm(autoPick) {
      deps.saveConfirmed(autoPick);
      report = null;
      log("setup.confirmed", { by: "dashboard", autoPick });
      deps.onConfirmed();
      return status();
    },
  };
}
