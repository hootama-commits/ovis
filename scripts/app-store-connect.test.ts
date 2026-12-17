import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_BUNDLE_ID, NOTIFICATIONS_BUNDLE_ID, isEditable, isLive, nextBuildNumber, pickProfile, type Profile, whatsNew } from "./app-store-connect.ts";
import { exportOptions, manualSigning } from "./ios-manual-signing.ts";
import { root } from "./shell-workflow-rules.ts";

const profile = (overrides: Partial<Profile>): Profile => ({ name: "Ovis", uuid: "u", content: "", expires: "2027-01-01T00:00:00.000+00:00", bundleId: APP_BUNDLE_ID, serials: ["5A1B"], ...overrides });

describe("app-store-connect.ts", () => {
  test("picks the newest App Store profile of the bundle that holds the certificate, whatever the serial's leading zeros or case", () => {
    const profiles = [
      profile({ name: "old", expires: "2026-12-31T00:00:00.000+00:00" }),
      profile({ name: "new", expires: "2027-06-01T00:00:00.000+00:00" }),
      profile({ name: "other certificate", expires: "2028-01-01T00:00:00.000+00:00", serials: ["99"] }),
      profile({ name: "extension", bundleId: NOTIFICATIONS_BUNDLE_ID }),
    ];
    expect(pickProfile(profiles, APP_BUNDLE_ID, "005a1b").name).toBe("new");
    expect(pickProfile(profiles, NOTIFICATIONS_BUNDLE_ID, "5A1B").name).toBe("extension");
    expect(() => pickProfile(profiles, NOTIFICATIONS_BUNDLE_ID, "77")).toThrow("No active IOS_APP_STORE profile for sh.ovis.app.notifications");
  });

  test("numbers the build one above the highest numeric build uploaded", () => {
    expect(nextBuildNumber(["9", "17", "16", "1.0"])).toBe(18);
    expect(nextBuildNumber([])).toBe(1);
  });

  test("tells a live version, and the versions that can still take a build", () => {
    expect([{ appStoreState: "READY_FOR_SALE" }, { appVersionState: "READY_FOR_DISTRIBUTION" }, { appVersionState: "PREPARE_FOR_SUBMISSION" }].map((state) => isLive({ id: "1", versionString: "1.0.8", ...state }))).toEqual([true, true, false]);
    expect(["PREPARE_FOR_SUBMISSION", "REJECTED", "READY_FOR_REVIEW", "WAITING_FOR_REVIEW", "IN_REVIEW", "READY_FOR_DISTRIBUTION"].map((appVersionState) => isEditable({ id: "1", versionString: "1.0.8", appVersionState }))).toEqual([true, true, true, false, false, false]);
  });

  test("gives Korean localizations the Korean notes and every other one the English notes", () => {
    const notes = { en: "Fixes.", ko: "수정." };
    expect(["en-US", "ko", "ko-KR", "ja"].map((locale) => whatsNew(locale, notes))).toEqual(["Fixes.", "수정.", "수정.", "Fixes."]);
  });
});

describe("ios-manual-signing.ts", () => {
  const signing = { teamId: "5987KT43TJ", profiles: { [APP_BUNDLE_ID]: "Ovis App Store", [NOTIFICATIONS_BUNDLE_ID]: "Ovis \"Push\" Store" } };
  const project = readFileSync(join(root, "apps/mobile/ios/App/App.xcodeproj/project.pbxproj"), "utf8");

  test("signs by hand only the Release configurations of App and OvisNotifications in the real project", () => {
    const { pbxproj, configs } = manualSigning(project, signing);
    expect(configs).toEqual({ [APP_BUNDLE_ID]: "504EC3181FED79650016851F", [NOTIFICATIONS_BUNDLE_ID]: "A67F098E31CE4D459B240019" });
    expect(pbxproj.match(/CODE_SIGN_STYLE = Manual;/g)).toHaveLength(2);
    expect(pbxproj.match(/CODE_SIGN_STYLE = Automatic;/g)).toHaveLength(2);
    expect(pbxproj).toContain('\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "Ovis \\"Push\\" Store";\n');
    expect(pbxproj).toContain('\t\t\t\tCODE_SIGN_IDENTITY = "Apple Distribution";\n\t\t\t\tDEVELOPMENT_TEAM = 5987KT43TJ;\n');
    expect(manualSigning(pbxproj, signing).pbxproj).toBe(pbxproj);
  });

  test("refuses a project without exactly one Release configuration for a bundle", () => {
    expect(() => manualSigning(project, { teamId: "5987KT43TJ", profiles: { "sh.ovis.other": "x" } })).toThrow("Expected one Release build configuration for sh.ovis.other, found 0");
  });

  test("exports for an App Store Connect upload, signed by hand with each bundle's profile", () => {
    const plist = exportOptions(signing);
    const unescape = (value: string): string => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const [before, profiles, after] = plist.split(/<key>provisioningProfiles<\/key>\s*<dict>([\s\S]*?)<\/dict>/);
    const entries = (xml: string) => Object.fromEntries([...xml.matchAll(/<key>([^<]*)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true|false)\/>)/g)].map((match) => [unescape(match[1]!), match[3] ? match[3] === "true" : unescape(match[2]!)]));
    expect(entries(`${before}${after}`)).toEqual({
      destination: "upload",
      manageAppVersionAndBuildNumber: false,
      method: "app-store-connect",
      signingCertificate: "Apple Distribution",
      signingStyle: "manual",
      teamID: "5987KT43TJ",
    });
    expect(entries(profiles!)).toEqual(signing.profiles);
  });
});
