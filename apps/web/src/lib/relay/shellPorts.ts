import type { Root } from "react-dom/client";
import type { RelayOffer } from "../../../../../packages/mux/relay-offer.ts";
import type { PairApprover } from "../../../../../packages/mux/relay-mux.ts";
import type { TelemetryOpenWay } from "../../../../../packages/protocol/telemetry.ts";
import type { MyPc } from "../account/myPcs.ts";
import type { createAccountController, PairingConsent } from "./accountController.ts";
import type { nativeDirectSocket, nativeDirectTailnet } from "./directSocket.ts";
import type { RelayDevice, SavedDevice, ShellDeviceStore } from "./device.ts";
import type { createPcSweep } from "./pcSweep.ts";
import type { PcFinding, ProbeTarget } from "./pcStatus.ts";
import type { Attempt, RelayShellMount, RelayShellState, SheetJoin, ShellEntry } from "./shellState.ts";
import type { openRelayTransport, RelayTransport } from "./transport.ts";
import type { createUpdateFlow } from "./updateFlow.ts";

export type LaunchTarget =
  | { readonly server_id: string; readonly target: SavedDevice; readonly source: "saved" }
  | { readonly server_id: string; readonly target: ProbeTarget; readonly source: "directory"; readonly owner: string; readonly openable?: true };

type Confirm = Extract<RelayShellState, { kind: "confirm" }>;

/**
 * What the parts cut out of mountRelayShell (shellFront.ts, shellFailure.ts, shellConnect.ts) read and write of the shell.
 * The shell owns every value here: a plain field is one of its constants, a getter reads one of its variables as it is
 * now, and a setter writes that variable, so each part sees and changes the one state the shell keeps.
 */
export interface ShellPorts {
  // the shell's constants
  readonly mount: RelayShellMount;
  readonly account: ReturnType<typeof createAccountController>;
  readonly decisions: NonNullable<RelayShellMount["accountStore"]>;
  readonly store: ShellDeviceStore;
  readonly sweep: ReturnType<typeof createPcSweep>;
  readonly label: string;
  readonly open: typeof openRelayTransport;
  readonly countOpen: (way: TelemetryOpenWay) => void;
  readonly navigate: (path: string) => void;
  readonly replace: (path: string) => void;
  readonly directSocket: ReturnType<typeof nativeDirectSocket>;
  readonly directTailnet: ReturnType<typeof nativeDirectTailnet> | undefined;
  readonly lastRead: Promise<unknown>;
  readonly launchedHere: boolean;
  readonly enrolling: Set<RelayTransport>;
  readonly linking: Map<string, Promise<void>>;
  readonly markedPairings: Map<string, { older?: RelayDevice }>;
  readonly refusedLinks: Map<string, unknown>;
  readonly updates: ReturnType<typeof createUpdateFlow>;
  // the shell's functions
  readonly show: (screen: RelayShellState, attempt?: Attempt | null) => void;
  readonly frontUp: () => boolean;
  readonly launchStays: () => boolean;
  readonly keepSaved: () => void;
  readonly accountProbeTargets: () => readonly ProbeTarget[];
  readonly syncRelayHints: (devices: readonly RelayDevice[]) => void;
  readonly keepRelayHint: (device: SavedDevice, hint?: string) => void;
  readonly registerPending: (serverId: string) => void;
  readonly codeLapsed: (offer: RelayOffer) => boolean;
  readonly askNewScan: (offer: RelayOffer) => void;
  readonly confirmOf: (offer: RelayOffer) => Confirm;
  readonly readAgain: (offer: RelayOffer, after: (now: Confirm) => void, asked?: Confirm) => void;
  readonly consentOf: (attempt: Attempt) => PairingConsent;
  readonly pair: (consent?: PairingConsent, addIfMissing?: boolean) => void;
  readonly cancelAttempt: () => void;
  readonly rowToJoin: (serverId: string) => MyPc | undefined;
  readonly joinAtOnce: (pc: MyPc, leaving?: boolean) => Promise<boolean>;
  readonly joinPc: (pc: Pick<MyPc, "server_id" | "join"> & { readonly name?: string | undefined }, options: { confirmed?: true; typed?: true; sheet: "new" | "join"; alone?: true; pairingFallback?: true }) => Promise<void>;
  readonly waitForPcRead: (attempt: Attempt, key: NonNullable<Attempt["accountOpen"]>) => Promise<void>;
  // what one part answers for another, which the shell hands on
  readonly connect: (attempt: Attempt) => Promise<void>;
  readonly failed: (error: unknown, attempt: Attempt) => Promise<void>;
  readonly forgetRow: (attempt: Attempt) => Promise<void>;
  readonly endpointOf: (offer: RelayOffer) => string;
  readonly findDirectoryHint: (attempt: Attempt) => Promise<string | undefined> | undefined;
  readonly moveAway: (from: RelayTransport) => Promise<void>;
  // the shell's variables a part reads only
  readonly accountRead: boolean;
  readonly launchResumed: boolean;
  readonly launching: boolean;
  readonly signedInNow: boolean;
  readonly sheetJoin: SheetJoin | null;
  readonly entries: number;
  readonly shown: RelayShellState | null;
  // the shell's variables a part writes
  entry: ShellEntry;
  left: boolean;
  last: Attempt | null;
  app: Root | null;
  shell: Root | null;
  transport: RelayTransport | null;
  opening: AbortController | null;
  hintAbort: AbortController | null;
  frontSteps: AbortController | null;
  holdTimer: ReturnType<typeof setTimeout> | undefined;
  comparison: { name: string | null; digits: string; matched: () => void; typed: boolean; alone?: true; approveOn?: PairApprover } | null;
  challenge: number;
  ownOffline: { readonly id: string; readonly finding: PcFinding } | null;
  openedBy: TelemetryOpenWay | null;
  directoryHintRead: { readonly attempt: Attempt; readonly result: Promise<string | undefined> } | undefined;
  lastPc: string | null;
  launched: boolean;
  accountLaunch: boolean;
  accountTried: boolean;
  launchCard: RelayShellState | null;
  launchSaved: readonly string[];
  launchOfflineSaved: readonly RelayDevice[];
  noneOnline: boolean;
  waitingPc: boolean;
  waitingPcName: string | null;
  checked: boolean;
  awayCheckAt: number;
}
