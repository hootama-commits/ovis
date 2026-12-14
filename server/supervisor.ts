import { runSupervisor } from "../apps/host/supervisor.ts"; await runSupervisor(process.env["OVIS_SOURCE_ROOT"] || undefined);
