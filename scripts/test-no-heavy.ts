// The first preload: `bun test` stops before any test file loads on a PC marked as not running tests
// (scripts/no-heavy-here.ts).
import { refuseHeavyHere } from "./no-heavy-here.ts";

refuseHeavyHere("bun test");
