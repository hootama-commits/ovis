import type { Translate } from "../i18n.ts";
import type { RegisteredDevice } from "../../../../../packages/account/registeredDevices.ts";

export function registeredDeviceName(row: RegisteredDevice, t: Translate): string {
  return row.label || t("Device {number}", { number: row.no });
}

export function registeredDeviceLastUse(row: RegisteredDevice, t: Translate): string {
  if (row.current) return t("In use now|pc state");
  return row.lastUse ? t("Last used {date}", { date: row.lastUse }) : t("Last use unknown");
}
