import type { BlockReceipt } from "../../../packages/protocol/account-devices-api.ts";
import { isJsonObject } from "../platform/http.ts";

/** Old apps stop sending a block only on a receipt naming that block. */
export function refuseBlock(record: unknown): BlockReceipt {
  return { outcome: "refused", reason: "record_invalid", id: isJsonObject(record) && typeof record.id === "string" ? record.id : "" };
}
