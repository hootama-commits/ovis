import Foundation
import NIOCore
import NIOSSH
import XCTest
@testable import OvisSshCore

/// SshConnection against a real sshd, as Android's SshFixtureTest: skipped unless OVIS_SSH_FIXTURE names one
/// (`host:port:user:/path/to/private-key:http-port`, an HTTP server on that machine's loopback at http-port; a
/// throwaway one: `sshd -D -f <config>` as yourself, with its own host key and authorized_keys file). The registry
/// test writes its own registration naming http-port in the account's ~/.ovis/bridges, so it runs only where that home
/// is a throwaway one too, marked by a file ~/.ovis-disposable-home; it also needs the server at http-port to answer
/// GET /api/health?scope=bridge as an Ovis does (SshLink.answersAsOvis), e.g. a real Ovis bridge in that home.
final class SshFixtureTests: XCTestCase {
    private struct Fixture {
        let host: String, port: Int, user: String, key: NIOSSHPrivateKey, httpPort: Int
    }

    private func fixture() throws -> Fixture {
        guard let spec = ProcessInfo.processInfo.environment["OVIS_SSH_FIXTURE"] else { throw XCTSkip("OVIS_SSH_FIXTURE is not set") }
        let parts = spec.split(separator: ":").map(String.init)
        guard parts.count == 5, let port = Int(parts[1]), let httpPort = Int(parts[4]) else { throw XCTSkip("OVIS_SSH_FIXTURE is host:port:user:key:http-port") }
        let key = try SshKeys.read(try String(contentsOfFile: parts[3], encoding: .utf8), passphrase: "").key
        return Fixture(host: parts[0], port: port, user: parts[2], key: key, httpPort: httpPort)
    }

    private func confirmed(_ f: Fixture) async throws -> SshConnection.HostKeyCheck {
        let first = SshConnection.HostKeyCheck()
        do {
            try await SshConnection.readHostKey(host: f.host, port: f.port, check: first)
            XCTFail("an unconfirmed host key let the connection on")
        } catch let failure as SshFailure {
            XCTAssertEqual(failure.kind, "host-key-unknown")
        }
        let seen = try XCTUnwrap(first.seenKey)
        return SshConnection.HostKeyCheck(expectedAlgorithm: first.seenAlgorithm, expectedKey: SshHostKeys.encode(seen))
    }

    func testSignsInRunsCommandsAndReachesTheMachinesLoopbackOverAConfirmedHostKey() async throws {
        let f = try fixture()
        let check = try await confirmed(f)
        let connection = try await SshConnection.open(host: f.host, port: f.port, check: check, user: f.user, key: f.key)
        defer { connection.close() }
        let echoed = try await connection.run("echo hi; echo ignored >&2", timeout: 10)
        XCTAssertEqual(echoed, "hi\n")
        do {
            try await connection.run("exit 3", timeout: 10, mustSucceed: true)
            XCTFail("a failed command passed")
        } catch let failure as SshFailure {
            XCTAssertEqual(failure.kind, "internal")
        }
        let lines = Holder<[String]>()
        try await connection.run("printf 'one\\ntwo\\n'", timeout: 10) { lines.value = (lines.value ?? []) + [$0] }
        XCTAssertEqual(lines.value, ["one", "two"])
        let alive = await connection.alive()
        XCTAssertTrue(alive)

        let channel = try await connection.openDirect(port: f.httpPort)
        var answer = Data()
        try await channel.executeThenClose { inbound, outbound in
            try await outbound.write(ByteBuffer(string: "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"))
            for try await bytes in inbound { answer.append(contentsOf: bytes.readableBytesView) }
        }
        XCTAssertTrue(String(decoding: answer, as: UTF8.self).hasPrefix("HTTP/1."))
    }

    /// A connection whose PC stops answering without a word (its sshd stopped here, as a suspended app or a lost NAT
    /// entry looks from the phone) is found dead within the check's deadline, not when TCP gives up.
    func testAConnectionThatStopsAnsweringIsFoundDeadInTime() async throws {
        let f = try fixture()
        let connection = try await SshConnection.open(host: f.host, port: f.port, check: try await confirmed(f), user: f.user, key: f.key)
        defer { connection.close() }
        let session = try await connection.run("echo $PPID", timeout: 10).trimmingCharacters(in: .whitespacesAndNewlines)
        XCTAssertNotNil(Int(session))
        kill(pid_t(Int32(session)!), SIGSTOP)
        defer { kill(pid_t(Int32(session)!), SIGCONT) }
        let started = Date()
        let alive = await connection.alive(seconds: 2)
        XCTAssertFalse(alive)
        XCTAssertLessThan(Date().timeIntervalSince(started), 5)
        XCTAssertFalse(connection.isActive)
    }

    func testAnotherHostKeyFailsClosedAndAnotherKeyIsRefused() async throws {
        let f = try fixture()
        let check = try await confirmed(f)
        let wrong = SshConnection.HostKeyCheck(expectedAlgorithm: check.expectedAlgorithm, expectedKey: SshHostKeys.encode(Data(repeating: 7, count: 51)))
        do {
            _ = try await SshConnection.open(host: f.host, port: f.port, check: wrong, user: f.user, key: f.key)
            XCTFail("another host key let the connection on")
        } catch let failure as SshFailure {
            XCTAssertEqual(failure.kind, "host-key-changed")
        }
        do {
            _ = try await SshConnection.open(host: f.host, port: f.port, check: check, user: f.user, key: NIOSSHPrivateKey(ed25519Key: .init()))
            XCTFail("an unknown key signed in")
        } catch let failure as SshFailure {
            XCTAssertEqual(failure.kind, "auth")
        }
    }

    /// The fixture's sshd shows a banner with a Tailscale check link (its Banner file) and takes no "none" sign-in.
    func testATailscaleCheckLinkReachesTheScreenAndANoneSignInRefusedIsAuth() async throws {
        let f = try fixture()
        let check = try await confirmed(f)
        do {
            _ = try await SshConnection.openTailscale(host: f.host, port: f.port, check: check, user: f.user, waitSeconds: 10) { banner in
                SshConnection.checkLink(banner).map { SshFailure("tailscale-check", "approve", command: $0) }
            }
            XCTFail("a sign-in with no key went on")
        } catch let failure as SshFailure {
            XCTAssertEqual(failure.kind, "tailscale-check")
            XCTAssertEqual(failure.command, "https://login.tailscale.com/a/fixture123")
        }
        let heard = Holder<[String]>()
        do {
            _ = try await SshConnection.openTailscale(host: f.host, port: f.port, check: check, user: f.user, waitSeconds: 10) { banner in
                heard.value = (heard.value ?? []) + [banner]
                return nil
            }
            XCTFail("a sign-in with no key went on")
        } catch let failure as SshFailure {
            XCTAssertEqual(failure.kind, "auth")
        }
        XCTAssertEqual(heard.value?.compactMap(SshConnection.checkLink), ["https://login.tailscale.com/a/fixture123"])
    }

    /// Against a real Tailscale SSH server, when OVIS_TAILSCALE_SSH names one (`host:user`, a PC of this Mac's tailnet
    /// running `tailscale up --ssh`): no key goes in, and either it signs in or it hands over its check link.
    func testARealTailscaleSshSignsInWithNoKeyOrHandsOverItsCheckLink() async throws {
        guard let spec = ProcessInfo.processInfo.environment["OVIS_TAILSCALE_SSH"] else { throw XCTSkip("OVIS_TAILSCALE_SSH is not set") }
        let parts = spec.split(separator: ":").map(String.init)
        let first = SshConnection.HostKeyCheck()
        _ = try? await SshConnection.readHostKey(host: parts[0], port: 22, check: first)
        let seen = try XCTUnwrap(first.seenKey)
        let check = SshConnection.HostKeyCheck(expectedAlgorithm: first.seenAlgorithm, expectedKey: SshHostKeys.encode(seen))
        do {
            let connection = try await SshConnection.openTailscale(host: parts[0], port: 22, check: check, user: parts[1], waitSeconds: 20) { banner in
                SshConnection.checkLink(banner).map { SshFailure("tailscale-check", "approve", command: $0) }
            }
            defer { connection.close() }
            let said = try await connection.run("echo tailscale-ssh-ok", timeout: 10)
            XCTAssertEqual(said, "tailscale-ssh-ok\n")
        } catch let failure as SshFailure where failure.kind == "tailscale-check" {
            XCTAssertNotNil(failure.command.flatMap(SshConnection.checkLink))
        }
    }

    /// Registrations this test made in the fixture account's registry, and the process there that owns them: it removes
    /// both when it ends, which `release` asks for and which happens by itself after two minutes.
    private struct OwnRegistrations {
        let owner: Int, safe: String, shared: String
    }

    /// Writes a registration of the fixture's Ovis (http-port) that only the account may write, owned by a process
    /// started for it; the second path is the test's to fill. Its name sorts first in the folder (`00-`), so of the
    /// registrations of herdr's default session there it is the one the phone takes. Skipped unless the account's home
    /// is a throwaway one (`~/.ovis-disposable-home`), as the registry it writes to is that home's.
    private func ownRegistrations(_ connection: SshConnection, _ f: Fixture) async throws -> OwnRegistrations {
        let disposable = try await connection.run("test -f \"$HOME/.ovis-disposable-home\" && echo disposable", timeout: 10)
        guard disposable.trimmingCharacters(in: .whitespacesAndNewlines) == "disposable" else {
            throw XCTSkip("the fixture account's home is not marked as a throwaway one (~/.ovis-disposable-home)")
        }
        let id = UUID().uuidString.lowercased()
        let made = try await connection.run(
            "umask 077; mkdir -p \"$HOME/.ovis/bridges\" && d=$(cd -P \"$HOME/.ovis/bridges\" && pwd -P) || exit 1; " +
            "safe=\"$d/00-ovis-fixture-\(id).json\"; shared=\"$d/ovis-fixture-\(id)-shared.json\"; " +
            "nohup sh -c 'sleep 120 & s=$!; trap \"kill $s 2>/dev/null; rm -f \\\"$1\\\" \\\"$2\\\"; exit 0\" HUP INT TERM; wait $s; rm -f \"$1\" \"$2\"' sh \"$safe\" \"$shared\" </dev/null >/dev/null 2>&1 & owner=$!; " +
            "printf '{\"port\":%s,\"pid\":%s,\"socket_path\":\"%s/herdr/herdr.sock\"}' \(f.httpPort) \"$owner\" \"$d/fixture-\(id)\" > \"$safe\" && printf '%s\\n%s\\n%s\\n' \"$owner\" \"$safe\" \"$shared\"",
            timeout: 10, mustSucceed: true)
        let parts = made.split(separator: "\n").map(String.init)
        guard parts.count == 3, let owner = Int(parts[0]) else { throw SshFailure("internal", "The fixture's registrations were not made: \(made)") }
        return OwnRegistrations(owner: owner, safe: parts[1], shared: parts[2])
    }

    /// Ends the owner of `own` over a connection of its own, the test's being possibly gone, which removes them; were
    /// this to fail too, the owner removes them itself within two minutes.
    private func release(_ own: OwnRegistrations, _ f: Fixture) async {
        guard let connection = try? await SshConnection.open(host: f.host, port: f.port, check: try await confirmed(f), user: f.user, key: f.key) else { return }
        defer { connection.close() }
        _ = try? await connection.run("kill -TERM \(own.owner) 2>/dev/null; true", timeout: 10)
    }

    /// A registration this test made, of the fixture's Ovis and writable by its account alone, is the one the phone
    /// opens, and the port it opens answers as Ovis; once a second one of the test's own may be written by anyone, the PC
    /// is refused with that path. Nothing the test did not make is changed.
    func testOpensAPcWhoseRegistryOnlyItsAccountMayWriteAndRefusesOneAnyoneMay() async throws {
        let f = try fixture()
        let connection = try await SshConnection.open(host: f.host, port: f.port, check: try await confirmed(f), user: f.user, key: f.key)
        defer { connection.close() }
        let own = try await ownRegistrations(connection, f)
        var failed: Error?
        do {
            let answer = try await connection.run(SshCommands.discover, timeout: 20)
            let read = answer.components(separatedBy: "\n").contains { $0.hasPrefix("D ") && $0.contains("\"pid\":\(own.owner),") && $0.contains("\"port\":\(f.httpPort),") }
            XCTAssertTrue(read, "the fixture's registration (port \(f.httpPort)) was not read")
            let port = try await SshLink.ovisPort(connection, waitSeconds: 0)
            XCTAssertEqual(port, f.httpPort, "the phone opened port \(port), not the fixture's \(f.httpPort) (its registration read: \(read))")
            let answers = try await SshLink.answersAsOvis(connection, port: port)
            XCTAssertTrue(answers, "port \(port) did not answer as Ovis")
            try await connection.run("umask 077; printf '{}' > '\(own.shared)' && chmod 666 '\(own.shared)'", timeout: 10, mustSucceed: true)
            do {
                _ = try await SshLink.ovisPort(connection, waitSeconds: 0)
                XCTFail("a registration anyone may write was taken")
            } catch let failure as SshFailure {
                XCTAssertEqual(failure.kind, "registry-unsafe")
                XCTAssertEqual(failure.message, own.shared)
            }
        } catch {
            failed = error
        }
        await release(own, f)
        if let failed { throw failed }
    }

    func testNothingAnswersOnAClosedPort() async throws {
        let f = try fixture()
        do {
            _ = try await SshConnection.open(host: "127.0.0.1", port: 1, check: .init(), user: f.user, key: f.key)
            XCTFail("a closed port answered")
        } catch let failure as SshFailure {
            XCTAssertEqual(failure.kind, "unreachable")
        }
    }
}
