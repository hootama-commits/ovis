import Foundation
import XCTest
@testable import OvisSshCore

/// Android's RegistryCheckTest: the bridge registry read as Ovis on a PC reads it, and what the phone refuses before it sends anything there.
final class RegistryCheckTests: XCTestCase {
    private let bridges = "/Users/me/.ovis/bridges"

    private func refusal(_ answer: String) -> SshFailure? {
        do {
            try RegistryCheck.require(answer)
            return nil
        } catch let refused as SshFailure {
            return refused
        } catch {
            XCTFail("\(error)")
            return nil
        }
    }

    private func body(_ path: String, _ text: String) -> String {
        "BODY \(path) \(Data(text.utf8).base64EncodedString())"
    }

    func testRefusesEveryPathThePcFoundUnsafeAndNamesIt() {
        // what the script prints for a registration writable by anyone, a link, carrying an ACL, on an NFSv4 mount, or
        // whose open file is not the one its path names
        for path in [bridges + "/world.json", bridges + "/link.json", bridges, bridges + "/acl.json", bridges + "/swapped.json"] {
            let refused = refusal("Darwin\narm64\nUNSAFE \(path)\nlauncher=launchd\n")
            XCTAssertEqual(refused?.kind, "registry-unsafe", path)
            XCTAssertEqual(refused?.message, path)
            XCTAssertEqual(refused?.command, path)
        }
    }

    func testRefusesAHomeFolderOthersMayChangeWithTheCommandThatFixesIt() {
        let refused = refusal("Darwin\narm64\nHOMEUNSAFE /Users/me\nlauncher=launchd\n")
        XCTAssertEqual(refused?.kind, "home-unsafe")
        XCTAssertEqual(refused?.message, "/Users/me")
        XCTAssertEqual(refused?.command, "chmod g-w,o-w ~")
        XCTAssertEqual(refusal("UNSAFE \(bridges)\nHOMEUNSAFE /Users/me\n")?.kind, "home-unsafe")
    }

    func testRefusesABodyThatIsNoRegistrationWithItsPath() {
        // as remote-host.ts parseDescriptors: past 16 KiB, not a JSON object, no slot named, or not base64 at all
        let lines = [
            body(bridges + "/big.json", "{\"socket_path\":\"/h/herdr.sock\",\"pad\":\"" + String(repeating: "x", count: 16 * 1024) + "\"}"),
            body(bridges + "/list.json", "[]"),
            body(bridges + "/slotless.json", "{\"port\":7400}"),
            body(bridges + "/empty.json", ""),
            "BODY \(bridges)/garbled.json %%%",
        ]
        for line in lines {
            let refused = refusal("Darwin\narm64\n" + line + "\n")
            XCTAssertEqual(refused?.kind, "registry-invalid", line)
            XCTAssertTrue(line.hasPrefix("BODY \(refused?.message ?? "-") "), line)
        }
    }

    func testTakesAnAnswerWithNothingUnsafe() {
        XCTAssertNil(refusal("Darwin\narm64\n" + body(bridges + "/a1.json", "{\"port\":7400,\"pid\":1,\"socket_path\":\"/h/herdr.sock\"}") + "\nlauncher=plugin\n"))
        XCTAssertNil(refusal("Darwin\narm64\nD {\"port\":7317,\"pid\":1}\nUNSAFE \nlauncher=none\n"))
    }

    #if os(macOS)
    /// The phone's registry read, then `tail`, run by `shell` with a fresh HOME after `setup`. An old bridge's registration
    /// of port 7317 is in place at the old path ($r); `new` writes a new bridge's, of port 7400, in the new folder ($n).
    /// `$$` is a live PID there.
    private func read(_ setup: String, shell: String = "/bin/sh", tail: String = "") throws -> String {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("ovis-registry-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let script = "umask 077; chmod 700 \"$HOME\"; r=\"$HOME/.config/herdr-web-ui/bridges\"; n=\"$HOME/.ovis/bridges\"; mkdir -p \"$r\"; " +
            "printf '{\"port\":7317,\"pid\":%s,\"socket_path\":\"/h/.config/herdr/herdr.sock\"}' \"$$\" > \"$r/a1.json\"; " +
            "new() { mkdir -p \"$n\" && printf '{\"port\":7400,\"pid\":%s,\"socket_path\":\"/h/.config/herdr/herdr.sock\"}' \"${1:-$$}\" > \"$n/a1.json\"; }; " +
            setup + "; " + RegistryCheck.read + tail
        let process = Process()
        process.executableURL = URL(fileURLWithPath: shell)
        process.arguments = shell.hasSuffix("zsh") ? ["-f", "-c", script] : ["-c", script]
        process.environment = ["HOME": home.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
        let out = Pipe()
        process.standardOutput = out
        try process.run()
        let answer = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        let real = home.resolvingSymlinksInPath().path
        return answer.replacingOccurrences(of: "/private" + home.path, with: "~").replacingOccurrences(of: real, with: "~").replacingOccurrences(of: home.path, with: "~")
    }

    private func port(_ answer: String) -> Int { SshCommands.parseDiscovery("Darwin\narm64\n" + answer).port }

    /// The port of every registration the answer names (`D <json>`), in order: what the phone could pick from.
    private func ports(_ answer: String) -> [Int] {
        answer.components(separatedBy: "\n").filter { $0.hasPrefix("D ") }.compactMap { line in
            ((try? JSONSerialization.jsonObject(with: Data(line.dropFirst(2).utf8))) as? [String: Any])?["port"] as? Int
        }
    }

    private func names(_ answer: String, _ line: String) -> Bool { answer.components(separatedBy: "\n").contains(line) }

    func testTakesTheNewFoldersRegistrationAndNeverTheOldOne() throws {
        let answer = try read("new")
        XCTAssertNil(refusal(answer), answer)
        XCTAssertEqual(port(answer), 7400, answer)
        XCTAssertEqual(ports(answer), [7400], answer)
    }

    func testANewFolderWhoseBridgeIsGoneStillKeepsTheOldPathUnread() throws {
        let answer = try read("new 2147483646")
        XCTAssertNil(refusal(answer), answer)
        XCTAssertTrue(answer.components(separatedBy: "\n").contains { $0.hasPrefix("BODY ~/.ovis/bridges/a1.json ") }, answer)
        XCTAssertEqual(ports(answer), [], answer)
    }

    func testRefusesANewRegistrationAnyoneMayWriteAndNeverTriesTheOldPath() throws {
        let answer = try read("new; chmod 666 \"$n/a1.json\"")
        XCTAssertEqual(refusal(answer)?.message, "~/.ovis/bridges/a1.json", answer)
        XCTAssertTrue(names(answer, "UNSAFE ~/.ovis/bridges/a1.json"), answer)
        XCTAssertEqual(ports(answer), [], answer)
    }

    func testRefusesANewBridgesFolderAnyoneMayWrite() throws {
        XCTAssertEqual(refusal(try read("new; chmod 777 \"$n\""))?.message, "~/.ovis/bridges")
    }

    func testRefusesANewRegistrationThatIsALink() throws {
        let answer = try read("new; mv \"$n/a1.json\" \"$HOME/elsewhere.json\"; ln -s \"$HOME/elsewhere.json\" \"$n/a1.json\"")
        XCTAssertEqual(refusal(answer)?.message, "~/.ovis/bridges/a1.json", answer)
        XCTAssertEqual(port(answer), 0, answer)
    }

    func testRefusesANewRegistrationThatIsNoneOrTooBig() throws {
        for contents in ["printf '[]'", "head -c 20000 /dev/zero | tr '\\0' ' '"] {
            let refused = refusal(try read("new; " + contents + " > \"$n/a1.json\""))
            XCTAssertEqual(refused?.kind, "registry-invalid", contents)
            XCTAssertEqual(refused?.message, "~/.ovis/bridges/a1.json", contents)
            XCTAssertEqual(refused?.command, "~/.ovis/bridges/a1.json", contents)
        }
    }

    func testAHomeFolderOthersMayChangeRefusesAndTheOldPathIsNotTried() throws {
        let answer = try read("new; chmod 770 \"$HOME\"")
        XCTAssertEqual(refusal(answer)?.kind, "home-unsafe", answer)
        XCTAssertEqual(refusal(answer)?.message, "~")
        XCTAssertEqual(ports(answer), [], answer)
    }

    /// The phone's whole discovery command (SshCommands.discover), run by this machine's sh with a fresh HOME after
    /// `setup`, with a herdr there that lists the Ovis plugin: so the answer's last line names the launcher.
    private func discovery(_ setup: String) throws -> String {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("ovis-registry-\(UUID().uuidString)")
        let bin = home.appendingPathComponent(".local/bin")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try "#!/bin/sh\ntest \"$1\" = plugin && echo 'devswha.ovis 1.0'\nexit 0\n".write(to: bin.appendingPathComponent("herdr"), atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bin.appendingPathComponent("herdr").path)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", "umask 077; chmod 700 \"$HOME\"; n=\"$HOME/.ovis/bridges\"; mkdir -p \"$n\"; " + setup + "; " + SshCommands.discover]
        process.environment = ["HOME": home.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
        let out = Pipe()
        process.standardOutput = out
        try process.run()
        let answer = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        return answer
    }

    /// Forty registrations of bridges that are gone, each near the 16 KiB a registration may be: more than the phone keeps of an answer.
    private let crowded = "i=0; while test $i -lt 40; do i=$((i + 1)); " +
        "printf '{\"port\":%s,\"pid\":2147483646,\"socket_path\":\"/h/s%s/herdr.sock\",\"pad\":\"%s\"}' $((7400 + i)) $i \"$(head -c 13000 /dev/zero | tr '\\0' x)\" > \"$n/b$i.json\"; done"

    func testReadsAWholeCrowdedAnswerToItsLauncherLine() throws {
        let answer = try discovery(crowded)
        XCTAssertGreaterThan(answer.utf8.count, SshConnection.outputBytes)
        let found = try SshCommands.discovered(answer)
        XCTAssertEqual(found.launcher, "plugin")
        XCTAssertEqual(found.port, 0)
    }

    func testAnAnswerCutAtWhatThePhoneKeepsIsIncompleteNeverMissingOvisOrABrokenRegistration() throws {
        let bytes = Array(try discovery(crowded).utf8)
        // a cut inside a registration's line, and one just after a whole line: neither may pass for a complete answer
        let insideALine = Array(bytes[..<SshConnection.outputBytes])
        let atALineEnd = Array(insideALine[...(insideALine.lastIndex(of: 10) ?? 0)])
        for cut in [insideALine, atALineEnd] {
            XCTAssertThrowsError(try SshCommands.discovered(String(decoding: cut, as: UTF8.self))) { error in
                XCTAssertEqual((error as? SshFailure)?.kind, "discovery-incomplete")
            }
        }
    }

    func testWithNoNewRegistrationTheOldPathIsReadWithTodaysChecks() throws {
        XCTAssertEqual(port(try read("true")), 7317)
        XCTAssertEqual(port(try read("mkdir -p \"$n\"")), 7317)
        // an old bridge's registration others may write is still read, as the phones read it before the new folder
        let shared = try read("chmod 666 \"$r/a1.json\"")
        XCTAssertNil(refusal(shared), shared)
        XCTAssertEqual(port(shared), 7317, shared)
        XCTAssertEqual(port(try read("mv \"$r/a1.json\" \"$HOME/elsewhere.json\"; ln -s \"$HOME/elsewhere.json\" \"$r/a1.json\"")), 0)
    }

    /// A Mac account's login shell is zsh, which neither splits words as the PC's script expects nor lets a glob that
    /// matches nothing pass: the read still finds the new registration there, and an empty old folder lets the rest of
    /// the discovery (the launcher test) run.
    func testAZshLoginShellReadsAsShDoes() throws {
        let found = try read("new", shell: "/bin/zsh", tail: "echo launcher=launchd")
        XCTAssertNil(refusal(found), found)
        XCTAssertEqual(port(found), 7400, found)
        XCTAssertEqual(SshCommands.parseDiscovery("Darwin\narm64\n" + found).launcher, "launchd", found)
        let empty = try read("rm -f \"$r/a1.json\"", shell: "/bin/zsh", tail: "echo launcher=launchd")
        XCTAssertEqual(SshCommands.parseDiscovery("Darwin\narm64\n" + empty).launcher, "launchd", empty)
    }
    #endif
}
